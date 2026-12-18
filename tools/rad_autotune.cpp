/* rad-autotune -- native hardware- and container-aware configuration tuner for Radiance.
 *
 * Inspects a .rad container (weights, MoE experts, vision tower, drafter, linear-attention
 * checkpoints, context limit, chat_template) alongside local GPU VRAM and host RAM to emit an
 * optimal YAML config, upsert into a fleet.yaml (--apply), and optionally run `rad-tune --cold-vram`
 * (--tune-kernels).
 */
#include "rad_env.h"
#include "iface.h"
#include "rad_device.h"

#include <sys/wait.h>
#include <unistd.h>

#include <algorithm>
#include <cctype>
#include <cinttypes>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <fstream>
#include <set>
#include <sstream>
#include <string>
#include <vector>

using namespace rad;

namespace {

void usage() {
    std::printf(
        "rad-autotune -- inspect a .rad container + GPU/RAM and generate tuned Radiance YAML\n"
        "\n"
        "usage: rad-autotune <model.rad> [options]\n"
        "\n"
        "  -m, --model FILE         .rad container path (or pass positionally)\n"
        "      --id NAME            model id in emitted YAML (default: derived from filename)\n"
        "      --aliases A,B        comma-separated aliases for fleet.yaml\n"
        "      --target-ctx N       desired context length (default 65536)\n"
        "      --profile MODE       agent (default) | fast | max-ctx\n"
        "      --vram-gib F         override detected GPU VRAM size in GiB\n"
        "      --ram-gib F          override detected available host RAM in GiB\n"
        "      --emit-yaml FILE     write standalone single-model YAML to FILE\n"
        "      --fleet-yaml FILE    target fleet.yaml to inspect/update\n"
                "      --persist-prefix-cache  emit prefix-cache-save/mib (persists conversations to disk\n"
        "                             as invertible token ids — opt-in, off by default)\n"
        "      --apply              upsert tuned entry into --fleet-yaml (and gpu0-exclusive group).\n"
        "                         Existing entries merge: hand-set keys are preserved, only\n"
        "                         missing keys are filled. Use --force to replace in full.\n"
        "      --force              with --apply: replace an existing entry instead of merging\n"
        "      --tune-kernels       run sibling rad-tune --cold-vram for this model & KV dtype\n"
        "      --json               print machine-readable JSON analysis + YAML block\n"
        "  -h, --help\n");
}

std::string to_lower(std::string s) {
    for (char& c : s) c = (char)std::tolower((unsigned char)c);
    return s;
}

std::string derive_id(const std::string& path) {
    size_t slash = path.find_last_of('/');
    std::string base = slash == std::string::npos ? path : path.substr(slash + 1);
    if (base.size() > 4 && base.compare(base.size() - 4, 4, ".rad") == 0)
        base.resize(base.size() - 4);
    std::string out;
    for (char c : base) {
        if (std::isalnum((unsigned char)c) || c == '.' || c == '-' || c == '_') out.push_back(c);
        else out.push_back('-');
    }
    return out.empty() ? "model" : out;
}

int64_t read_avail_ram_mib() {
    std::ifstream f("/proc/meminfo");
    std::string line;
    while (std::getline(f, line)) {
        if (line.rfind("MemAvailable:", 0) == 0) {
            long long kb = 0;
            if (std::sscanf(line.c_str() + 13, "%lld", &kb) == 1 && kb > 0)
                return kb / 1024;
        }
    }
    return 16384;
}

std::string json_escape(const std::string& s) {
    std::string out;
    out.reserve(s.size() + 8);
    for (unsigned char c : s) {
        switch (c) {
            case '"': out += "\\\""; break;
            case '\\': out += "\\\\"; break;
            case '\n': out += "\\n"; break;
            case '\r': out += "\\r"; break;
            case '\t': out += "\\t"; break;
            default:
                if (c < 0x20) {
                    char buf[8];
                    std::snprintf(buf, sizeof(buf), "\\u%04x", c);
                    out += buf;
                } else {
                    out.push_back((char)c);
                }
        }
    }
    return out;
}

struct ContainerProfile {
    std::string id;
    std::string path;
    std::string arch;
    std::string quant;
    int64_t n_layers = 0;
    int64_t n_head_kv = 0;
    int64_t head_dim = 0;
    int64_t n_expert = 0;
    int64_t n_ctx_train = 0;
    int64_t total_bytes = 0;
    int64_t expert_bytes = 0;
    int64_t vision_bytes = 0;
    int64_t embed_bytes = 0;
    bool has_vision = false;
    bool has_drafter = false;
    bool has_linear_attn = false;
    int64_t full_attn_layers = 0;
    bool has_reasoning_effort = false;
    bool high_reasoning_explicit = false;
    bool has_qsa_or_mla = false;
    bool cpu_tail_eligible = false;
};

struct TunedPlan {
    int64_t vram_mib = 16384;
    int64_t avail_ram_mib = 16384;
    int64_t target_ctx = 65536;
    int max_num_seqs = 1;
    std::string kv_cache_dtype = "i8";
    std::string placement = "all_vram";
    bool vision_in_ram = false;
    int64_t host_pool_mib = 0;
    double expert_pin_top = 0.0;
    int checkpoint_slots = 0;
    std::string checkpoint_dtype;
    bool checkpoint_draft_window = false;
    bool kv_streaming = false;
    int64_t kv_resident = 0;
    int64_t kv_host_tokens = 0;
    std::string prefix_cache_save;
    int64_t prefix_cache_mib = 0;
    bool recommend_cpu_tail = false;
    std::string reasoning_effort;
    bool map_high_to_medium = false;
    bool bounded_budgets = false;
    double est_vram_gib = 0.0;
    double untuned_vram_gib = 0.0;
    double vram_saved_gib = 0.0;
    std::vector<std::string> aliases;
};

ContainerProfile inspect_container(const RadFile& f, const RadModelMeta& meta, const std::string& path,
                                   const std::string& override_id) {
    ContainerProfile cp;
    cp.id = override_id.empty() ? derive_id(path) : override_id;
    cp.path = path;
    cp.arch = meta.arch_id ? meta.arch_id : "";
    cp.quant = meta.quant ? meta.quant : "";
    cp.n_layers = meta.n_layers > 0 ? meta.n_layers : rad_meta_geti(&meta, "text_config.num_hidden_layers", 32);
    cp.n_head_kv = meta.n_head_kv > 0 ? meta.n_head_kv : rad_meta_geti(&meta, "text_config.num_key_value_heads", 8);
    cp.head_dim = meta.head_dim > 0 ? meta.head_dim : rad_meta_geti(&meta, "text_config.head_dim", 128);
    cp.n_expert = meta.n_expert > 0 ? meta.n_expert : rad_meta_geti(&meta, "text_config.num_experts", 0);
    cp.n_ctx_train = meta.n_ctx_train;
    if (cp.n_ctx_train <= 0) {
        cp.n_ctx_train = rad_meta_geti(&meta, "text_config.model_max_length",
                                       rad_meta_geti(&meta, "model_max_length",
                                                     rad_meta_geti(&meta, "max_position_embeddings", 0)));
    }

    /* Vision-tower detection: tensor names are unreliable across families (qwen3.5 names the
     * tower `v.*`, others use vision./visual./mm_projector), so the authoritative signal is the
     * container metadata — vision_config.* keys or an image_token_id. Bytes are then accounted
     * from whichever naming this container uses. */
    bool vision_meta = false;
    for (int64_t i = 0; i < f.meta_count(); ++i) {
        const RadFileKV& kv = f.meta_at(i);
        const std::string k = to_lower(f.str(kv.key));
        if (k.find("vision_config") != std::string::npos || k.find("image_token_id") != std::string::npos ||
            k.find("visual.") != std::string::npos) {
            vision_meta = true;
        }
    }

    std::set<int32_t> linear_layers;
    std::set<int32_t> full_layers;
    for (int64_t i = 0; i < f.entry_count(); ++i) {
        const RadFileEntry& e = f.entry(i);
        cp.total_bytes += (int64_t)e.bytes;
        if (e.expert >= 0) {
            cp.expert_bytes += (int64_t)e.bytes;
        }
        const std::string nm = to_lower(f.str(e.name));
        const bool vision_named = nm.find("vision") != std::string::npos ||
            nm.find("visual.") != std::string::npos || nm.find("mm_projector") != std::string::npos ||
            (vision_meta && nm.rfind("v.", 0) == 0);
        if (vision_named) {
            cp.has_vision = true;
            cp.vision_bytes += (int64_t)e.bytes;
        }
        if (nm.find("token_embd") != std::string::npos) {
            cp.embed_bytes += (int64_t)e.bytes;
        }
        if (nm.find("draft") != std::string::npos || nm.find("mtp") != std::string::npos ||
            nm.find("dflash") != std::string::npos) {
            cp.has_drafter = true;
        }
        if (nm.find("linear_attn") != std::string::npos || nm.find("deltanet") != std::string::npos ||
            nm.find("shortconv") != std::string::npos || nm.find("conv1d") != std::string::npos ||
            nm.find(".ssm.") != std::string::npos || nm.find(".mamba") != std::string::npos) {
            cp.has_linear_attn = true;
            if (e.layer >= 0) linear_layers.insert(e.layer);
        } else if (e.layer >= 0 && (nm.find("self_attn") != std::string::npos ||
                                    nm.find(".attn.") != std::string::npos ||
                                    nm.find("k_proj") != std::string::npos)) {
            full_layers.insert(e.layer);
        }
        if (nm.find("indexer.index_qk_proj") != std::string::npos ||
            nm.find("kv_a_proj") != std::string::npos) {
            cp.has_qsa_or_mla = true;
        }
    }

    /* even when the tower's tensors use a naming this build does not recognise, the metadata
     * is proof a vision tower exists — placement advice must not lose it */
    if (vision_meta) cp.has_vision = true;

    const std::string arch_l = to_lower(cp.arch);
    const std::string quant_l = to_lower(cp.quant);
    if (arch_l.find("qwen4exp") != std::string::npos || arch_l.find("glm5") != std::string::npos ||
        arch_l.find("deepseek") != std::string::npos) {
        cp.has_qsa_or_mla = true;
    }
    cp.cpu_tail_eligible = (cp.n_expert > 0) &&
        (quant_l.find("iq8r") != std::string::npos || quant_l.find("i8") != std::string::npos) &&
        quant_l.find("tcq") == std::string::npos && quant_l.find("exl3") == std::string::npos;

    for (int64_t i = 0; i < f.meta_count(); ++i) {
        const RadFileKV& kv = f.meta_at(i);
        const std::string k = to_lower(f.str(kv.key));
        const std::string v = kv.type == RAD_P_STR ? to_lower(f.str(kv.v.s)) : "";
        if (k.find("draft") != std::string::npos || k.find("dflash") != std::string::npos ||
            k.find("mtp") != std::string::npos || v.find("dflash") != std::string::npos) {
            cp.has_drafter = true;
        }
    }

    int64_t full_cnt = 0;
    for (int32_t l : full_layers) {
        if (!linear_layers.count(l)) ++full_cnt;
    }
    if (full_cnt > 0) {
        cp.full_attn_layers = full_cnt;
    } else if (cp.has_linear_attn) {
        cp.full_attn_layers = std::max<int64_t>(1, cp.n_layers / 4);
    } else {
        cp.full_attn_layers = std::max<int64_t>(1, cp.n_layers);
    }

    const VocabSection v = f.vocab();
    if (v && v.h && v.h->chat_template) {
        const std::string ct = to_lower(f.str(v.h->chat_template));
        cp.has_reasoning_effort = ct.find("reasoning_effort") != std::string::npos;
        cp.high_reasoning_explicit =
            ct.find("'high'") != std::string::npos || ct.find("\"high\"") != std::string::npos;
    }
    return cp;
}

double kv_bytes_per_elem(const std::string& kv) {
    if (kv == "bf16") return 2.0;
    if (kv == "i8") return 1.05;
    if (kv == "i6r") return 0.78;
    return 0.54; /* i4r */
}

double kv_pool_mib(const ContainerProfile& cp, int64_t ctx, int seqs, const std::string& kv) {
    const double per_tok_elems =
        2.0 * (double)cp.full_attn_layers * (double)std::max<int64_t>(1, cp.n_head_kv) *
        (double)std::max<int64_t>(64, cp.head_dim);
    /* The server provisions for the worst case: max-num-seqs full-length sessions
     * (measured on rx9060xt: 2x64K sessions -> 135104 tokens provisioned). */
    const double total_tokens = (double)ctx * std::max(1, seqs);
    return (per_tok_elems * total_tokens * kv_bytes_per_elem(kv)) / (1024.0 * 1024.0);
}

TunedPlan synthesize_plan(const ContainerProfile& cp, int64_t req_ctx, const std::string& profile,
                          int64_t vram_mib, int64_t avail_ram_mib, bool persist_prefix_cache,
                          const std::vector<std::string>& aliases) {
    TunedPlan pl;
    pl.vram_mib = vram_mib;
    pl.avail_ram_mib = avail_ram_mib;
    pl.aliases = aliases;

    int64_t max_ctx = req_ctx;
    if (profile == "fast") max_ctx = std::min<int64_t>(req_ctx, 32768);
    if (cp.n_ctx_train > 0) max_ctx = std::min<int64_t>(max_ctx, cp.n_ctx_train);
    pl.target_ctx = std::max<int64_t>(4096, max_ctx);

    const int64_t mib = 1024ll * 1024ll;
    pl.vision_in_ram = cp.has_vision && vram_mib <= 24576;
    const int64_t active_weight_bytes =
        cp.total_bytes - (pl.vision_in_ram ? cp.vision_bytes : 0) - cp.embed_bytes;
    const int64_t active_weight_mib = active_weight_bytes / mib;
    const int64_t expert_mib = cp.expert_bytes / mib;

    double resident_weight_mib = (double)active_weight_mib;
    if (cp.n_expert > 0 && active_weight_mib > (vram_mib - 1536)) {
        pl.placement = "expert_tiered";
        const int64_t non_expert_mib = std::max<int64_t>(512, active_weight_mib - expert_mib);
        pl.host_pool_mib =
            std::max<int64_t>(4096, std::min<int64_t>(expert_mib + 2048,
                                                      std::max<int64_t>(4096, avail_ram_mib - 6144)));
        const int64_t avail_for_pin = std::max<int64_t>(0, vram_mib - 2048 - non_expert_mib);
        double pin = expert_mib > 0 ? (double)avail_for_pin / (double)expert_mib : 0.25;
        pin = std::max(0.15, std::min(0.45, pin));
        pl.expert_pin_top = std::round(pin * 100.0) / 100.0;
        resident_weight_mib = (double)non_expert_mib + (double)expert_mib * pl.expert_pin_top;
        pl.max_num_seqs = 1;
    } else {
        pl.placement = "all_vram";
        pl.max_num_seqs = (profile == "max-ctx") ? 1 : 2;
    }

    /* Memory model calibrated against the server's own measured VRAM budget on rx9060xt
     * (qwen3.8-27b, 64K x 2 seqs, i4r):
     *  - the "16 GiB" card exposes 15.92 GiB, and the fleet could only claim 13.87 GiB of it:
     *    ~2.0 GiB is eaten by the desktop, driver context and code objects before the model
     *    sees a byte. The old fixed 384 MiB headroom underestimated this by ~1.7 GiB, which is
     *    precisely how the production qwen38 config ended up with a 16%-backed KV cache.
     *  - the activation arena is computed from the buffer plan and scales with ctx x seqs:
     *    measured 952 MiB at 128K total tokens (~7.3 MiB per K-token), not a fixed 512 MiB.
     *  - step staging + hardware queues + driver drift add a fixed ~165 MiB.
     */
    const int64_t system_overhead_mib = 2048;
    const int64_t fixed_runtime_mib = 165;
    const double arena_per_ktok_mib = 7.3;
    const int64_t budget_mib = std::max<int64_t>(1024, vram_mib - system_overhead_mib);
    const std::vector<std::string> kv_order =
        (profile == "max-ctx")
            ? std::vector<std::string>{"i4r", "i6r", "i8"}
            : std::vector<std::string>{"i8", "i6r", "i4r"};

    if (cp.has_qsa_or_mla && (pl.placement == "expert_tiered" || active_weight_mib > (int64_t)(vram_mib * 0.72))) {
        pl.kv_streaming = true;
        pl.kv_resident = 8192;
        pl.kv_host_tokens = pl.target_ctx * pl.max_num_seqs;
    }

    auto arena_mib = [&](int64_t ctx, int seqs) {
        return ((double)ctx * std::max(1, seqs) / 1024.0) * arena_per_ktok_mib + fixed_runtime_mib;
    };

    bool fitted = false;
    const int seq_start = pl.max_num_seqs;
    /* Degradation order is a policy decision, not an accident of loop nesting:
     *  - agent keeps context depth at all costs — agentic prompts are tens of thousands of
     *    tokens (the production failure was a 30K prompt that fit the config on paper), while
     *    seqs=2 only smooths background compaction. Concurrency degrades first, ctx last.
     *  - fast/max-ctx trim context before concurrency.
     * Dtype quality is always the innermost preference. */
    std::vector<std::pair<int, int64_t>> candidates;
    {
        const std::vector<int64_t> ctx_steps = {pl.target_ctx, 32768, 16384, 8192};
        if (profile == "agent") {
            for (int sq = seq_start; sq >= 1; --sq) candidates.push_back({sq, pl.target_ctx});
            for (int64_t c : ctx_steps) {
                if (c >= pl.target_ctx) continue;
                for (int sq = seq_start; sq >= 1; --sq) candidates.push_back({sq, c});
            }
        } else {
            for (int sq = seq_start; sq >= 1; --sq) {
                for (int64_t c : ctx_steps) {
                    if (c <= pl.target_ctx) candidates.push_back({sq, c});
                }
            }
        }
    }
    for (const auto& cand : candidates) {
        if (fitted) break;
        const int seqs = cand.first;
        const int64_t ctx_try = cand.second;
        for (const std::string& kv : kv_order) {
            const double kv_mib = pl.kv_streaming
                ? kv_pool_mib(cp, std::min<int64_t>(ctx_try, pl.kv_resident), seqs, kv)
                : kv_pool_mib(cp, ctx_try, seqs, kv);
            const double arena = arena_mib(ctx_try, seqs);
            if (resident_weight_mib + kv_mib + arena <= (double)budget_mib) {
                pl.kv_cache_dtype = kv;
                pl.target_ctx = ctx_try;
                pl.max_num_seqs = seqs;
                if (pl.kv_streaming) pl.kv_host_tokens = ctx_try * seqs;
                pl.est_vram_gib =
                    (resident_weight_mib + kv_mib + arena) / 1024.0;
                fitted = true;
                break;
            }
        }
    }
    if (!fitted) {
        pl.kv_cache_dtype = "i4r";
        pl.max_num_seqs = 1;
        if (pl.kv_streaming) pl.kv_host_tokens = pl.target_ctx;
        const double kv_mib = pl.kv_streaming
            ? kv_pool_mib(cp, std::min<int64_t>(pl.target_ctx, pl.kv_resident), 1, "i4r")
            : kv_pool_mib(cp, pl.target_ctx, 1, "i4r");
        pl.est_vram_gib =
            (resident_weight_mib + kv_mib + arena_mib(pl.target_ctx, 1)) / 1024.0;
    }

    const double raw_weight_mib = (double)cp.total_bytes / (double)mib;
    const double raw_kv_mib = kv_pool_mib(cp, pl.target_ctx, pl.max_num_seqs, "bf16");
    pl.untuned_vram_gib = (raw_weight_mib + raw_kv_mib + arena_mib(pl.target_ctx, pl.max_num_seqs)) / 1024.0;
    pl.vram_saved_gib = std::max(0.0, pl.untuned_vram_gib - pl.est_vram_gib);

    if (profile == "agent" && !pl.kv_streaming && persist_prefix_cache) {
        pl.prefix_cache_save = "${RADIANCE_STATE_DIR}/" + cp.id + "-prefix.cache";
        /* prefix-cache-save is dead config without prefix-cache-mib (the host tier it
         * persists) — the server itself warns it "saves nothing". Size the tier for the
         * worst-case live set plus rotation slack, bounded by host RAM. */
        const double worst_case_kv_mib = kv_pool_mib(cp, pl.target_ctx, pl.max_num_seqs, pl.kv_cache_dtype);
        const int64_t sized = (int64_t)std::ceil(worst_case_kv_mib * 1.5);
        const int64_t ram_cap = std::max<int64_t>(256, avail_ram_mib / 4);
        pl.prefix_cache_mib = std::max<int64_t>(256, std::min<int64_t>(sized, std::min<int64_t>(ram_cap, 4096)));
    }
    pl.recommend_cpu_tail = (pl.placement == "expert_tiered" && cp.cpu_tail_eligible);

    if (cp.has_linear_attn) {
        pl.checkpoint_slots = (pl.placement == "expert_tiered") ? 8 : 16;
        pl.checkpoint_dtype = "bf16";
        pl.checkpoint_draft_window = cp.has_drafter;
    }

    if (cp.has_reasoning_effort && profile != "max-ctx") {
        pl.reasoning_effort = "medium";
        pl.map_high_to_medium = !cp.high_reasoning_explicit;
        pl.bounded_budgets = (profile == "agent");
    }
    return pl;
}

std::string render_model_block(const ContainerProfile& cp, const TunedPlan& pl,
                               const std::string& model_path) {
    std::ostringstream os;
    os << "  " << cp.id << ":\n";
    os << "    model: " << model_path << "\n";
    if (!pl.aliases.empty()) {
        os << "    aliases: [";
        for (size_t i = 0; i < pl.aliases.size(); ++i) {
            if (i) os << ", ";
            os << "\"" << pl.aliases[i] << "\"";
        }
        os << "]\n";
    }
    os << "    max-model-len: " << pl.target_ctx << "\n";
    os << "    max-num-seqs: " << pl.max_num_seqs << "\n";
    os << "    kv-cache-dtype: " << pl.kv_cache_dtype << "\n";
    if (pl.placement == "expert_tiered") {
        os << "    placement: expert_tiered\n";
        os << "    weights-disk-tier: false\n";
        os << "    host-pool-mib: " << pl.host_pool_mib << "\n";
        char pin_buf[32];
        std::snprintf(pin_buf, sizeof(pin_buf), "%.2f", pl.expert_pin_top);
        os << "    expert-pin-top: " << pin_buf << "\n";
    }
    if (pl.vision_in_ram) os << "    vision-tower-placement: ram\n";
    if (pl.kv_streaming) {
        os << "    kv-resident: " << pl.kv_resident << "\n";
        os << "    kv-host-tokens: " << pl.kv_host_tokens << "\n";
    }
    if (!pl.prefix_cache_save.empty()) {
        os << "    prefix-cache-mib: " << pl.prefix_cache_mib << "\n";
        os << "    prefix-cache-save: " << pl.prefix_cache_save << "\n";
    }
    if (pl.checkpoint_slots > 0) {
        os << "    checkpoint-slots: " << pl.checkpoint_slots << "\n";
        os << "    checkpoint-dtype: " << pl.checkpoint_dtype << "\n";
        if (pl.checkpoint_draft_window) os << "    checkpoint-draft-window: true\n";
    }
    if (!pl.reasoning_effort.empty()) {
        os << "    reasoning-effort: " << pl.reasoning_effort << "\n";
        if (pl.map_high_to_medium) {
            os << "    reasoning-effort-map:\n";
            os << "      high: medium\n";
        }
        if (pl.bounded_budgets) {
            os << "    reasoning-effort-budgets:\n";
            os << "      low: {min-tokens: 0, max-tokens: 1024}\n";
            os << "      medium: {min-tokens: 0, max-tokens: 4096}\n";
            os << "      xhigh: {min-tokens: 0, max-tokens: 8192}\n";
        }
    }
    os << "    metadata:\n";
    os << "      autotuned: true\n";
    /* Calibration provenance: what this run predicted the server would provision.
     * The TUI doctor compares the live measured KV backing against these and reports
     * drift — the feedback loop that keeps the memory model honest. Keys are prefixed
     * so they read as autotune's claim, not the config's promise. */
    const double pred_kv_mib = kv_pool_mib(cp, pl.target_ctx, pl.max_num_seqs, pl.kv_cache_dtype);
    os << "      autotune-kv-tokens: " << (long long)(pl.target_ctx * std::max(1, pl.max_num_seqs)) << "\n";
    os << "      autotune-kv-mib: " << (long long)std::ceil(pred_kv_mib) << "\n";
    if (pl.recommend_cpu_tail) os << "      cpu_tail_recommended: true\n";
    os << "      arch: " << (cp.arch.empty() ? "unknown" : cp.arch) << "\n";
    return os.str();
}

std::string render_standalone_yaml(const std::string& model_block) {
    return "server:\n  host: 127.0.0.1\n  port: 8098\nmodels:\n" + model_block;
}

/* A top-level key of a model entry (`    key:` at 4-space indent) plus the lines it spans,
 * nested content included. The unit of merge for the non-clobbering upsert. */
struct YamlKeySpan {
    std::string key;
    std::vector<std::string> lines; /* verbatim, first line included */
};

std::vector<YamlKeySpan> parse_entry_keys(const std::vector<std::string>& blk) {
    std::vector<YamlKeySpan> out;
    for (size_t i = 1; i < blk.size(); ++i) { /* line 0 is the `  id:` header */
        const std::string& l = blk[i];
        const bool is_key = l.size() > 4 && l[0] == ' ' && l[1] == ' ' && l[2] == ' ' && l[3] == ' ' &&
                            !std::isspace((unsigned char)l[4]) && l.find(':') != std::string::npos;
        if (is_key) {
            YamlKeySpan ks;
            ks.key = l.substr(4, l.find(':') - 4);
            ks.lines.push_back(l);
            out.push_back(ks);
        } else if (!out.empty()) {
            out.back().lines.push_back(l);
        }
    }
    return out;
}

std::vector<std::string> parse_alias_list(const std::string& line) {
    std::vector<std::string> out;
    const size_t open = line.find('[');
    const size_t close = line.rfind(']');
    if (open == std::string::npos || close == std::string::npos || close <= open) return out;
    std::string cur;
    bool in_q = false;
    for (size_t i = open + 1; i < close; ++i) {
        const char c = line[i];
        if (c == '"') {
            in_q = !in_q;
        } else if (c == ',' && !in_q) {
            if (!cur.empty()) out.push_back(cur);
            cur.clear();
        } else if (in_q) {
            cur.push_back(c);
        }
    }
    if (!cur.empty()) out.push_back(cur);
    return out;
}

/* Recompute the autotune-kv-tokens/autotune-kv-mib prediction metadata from the EFFECTIVE
 * values in a finalised entry block. The prediction must describe the config as written —
 * in merge mode the user's hand-tuned ctx/seqs/dtype win over the plan, so keys rendered
 * from the plan alone would predict a configuration the server never runs. */
void refresh_prediction_metadata(std::vector<std::string>& entry, const ContainerProfile& cp) {
    int64_t ctx = 65536, seqs = 1;
    std::string dtype = "i8";
    int meta_idx = -1, meta_end = -1;
    for (size_t i = 1; i < entry.size(); ++i) {
        const std::string& l = entry[i];
        if (l.rfind("    max-model-len:", 0) == 0) ctx = std::atoll(l.c_str() + 18);
        else if (l.rfind("    max-num-seqs:", 0) == 0) seqs = std::atoll(l.c_str() + 17);
        else if (l.rfind("    kv-cache-dtype:", 0) == 0) {
            dtype = l.substr(19);
            while (!dtype.empty() && dtype.back() == ' ') dtype.pop_back();
        } else if (l.rfind("    metadata:", 0) == 0) {
            meta_idx = (int)i;
            meta_end = (int)entry.size();
            for (size_t j = i + 1; j < entry.size(); ++j) {
                const std::string& ml = entry[j];
                if (ml.size() >= 5 && ml[0] == ' ' && ml[1] == ' ' && ml[2] == ' ' && ml[3] == ' ' &&
                    std::isspace((unsigned char)ml[4])) continue; /* still inside metadata */
                meta_end = (int)j;
                break;
            }
        }
    }
    if (ctx <= 0) ctx = 65536;
    if (seqs <= 0) seqs = 1;
    const long long tokens = (long long)ctx * (long long)seqs;
    const long long mib = (long long)std::ceil(kv_pool_mib(cp, ctx, (int)seqs, dtype));
    const std::string tok_line = "      autotune-kv-tokens: " + std::to_string(tokens);
    const std::string mib_line = "      autotune-kv-mib: " + std::to_string(mib);

    bool wrote_tok = false, wrote_mib = false;
    if (meta_idx >= 0) {
        for (int i = meta_idx + 1; i < meta_end; ++i) {
            if (entry[(size_t)i].rfind("      autotune-kv-tokens:", 0) == 0) {
                entry[(size_t)i] = tok_line;
                wrote_tok = true;
            } else if (entry[(size_t)i].rfind("      autotune-kv-mib:", 0) == 0) {
                entry[(size_t)i] = mib_line;
                wrote_mib = true;
            }
        }
        std::vector<std::string> ins;
        if (!wrote_tok) ins.push_back(tok_line);
        if (!wrote_mib) ins.push_back(mib_line);
        if (!ins.empty())
            entry.insert(entry.begin() + meta_end, ins.begin(), ins.end());
    } else {
        entry.push_back("    metadata:");
        entry.push_back("      autotuned: true");
        entry.push_back(tok_line);
        entry.push_back(mib_line);
    }
}

/* Merge two entry blocks key by key. Existing (user/Hand-tuned) values win for every key
 * autotune emits; autotune only fills keys the entry does not already have, and appends
 * nothing it does not own. Two exceptions union instead of keep: aliases (both matter) and
 * metadata sub-keys (autotune adds its provenance, the user keeps everything else). */
std::vector<std::string> merge_entry_blocks(const std::vector<std::string>& old_blk,
                                            const std::vector<std::string>& new_blk,
                                            int* n_preserved, int* n_added) {
    const std::vector<YamlKeySpan> old_keys = parse_entry_keys(old_blk);
    const std::vector<YamlKeySpan> new_keys = parse_entry_keys(new_blk);
    auto find_old = [&](const std::string& k) -> const YamlKeySpan* {
        for (const auto& ks : old_keys) if (ks.key == k) return &ks;
        return nullptr;
    };

    std::vector<std::string> merged;
    merged.push_back(old_blk.empty() ? new_blk[0] : old_blk[0]); /* `  id:` header */
    std::set<std::string> emitted;

    for (const YamlKeySpan& nk : new_keys) {
        const YamlKeySpan* ok = find_old(nk.key);
        if (!ok) {
            for (const std::string& l : nk.lines) merged.push_back(l);
            ++*n_added;
        } else if (nk.key == "aliases") {
            std::vector<std::string> uni;
            for (const std::string& a : parse_alias_list(ok->lines[0])) uni.push_back(a);
            for (const std::string& a : parse_alias_list(nk.lines[0])) {
                if (std::find(uni.begin(), uni.end(), a) == uni.end()) uni.push_back(a);
            }
            std::string al = "    aliases: [";
            for (size_t i = 0; i < uni.size(); ++i) {
                if (i) al += ", ";
                al += "\"" + uni[i] + "\"";
            }
            al += "]";
            merged.push_back(al);
            ++*n_preserved;
        } else if (nk.key == "metadata") {
            /* union of sub-keys: old lines first, then new sub-keys the old block lacks */
            std::set<std::string> have;
            for (const std::string& l : ok->lines) {
                merged.push_back(l);
                if (l.size() > 6 && !std::isspace((unsigned char)l[6]) && l.find(':') != std::string::npos)
                    have.insert(l.substr(6, l.find(':') - 6));
            }
            for (size_t i = 1; i < nk.lines.size(); ++i) {
                const std::string& l = nk.lines[i];
                if (l.size() > 6 && !std::isspace((unsigned char)l[6]) && l.find(':') != std::string::npos) {
                    if (!have.count(l.substr(6, l.find(':') - 6))) merged.push_back(l);
                }
            }
            ++*n_preserved;
        } else {
            for (const std::string& l : ok->lines) merged.push_back(l);
            ++*n_preserved;
        }
        emitted.insert(nk.key);
    }
    /* user keys autotune does not emit at all (priority, vision-tower-placement,
     * gpu-headroom-mib, ttl, ...) survive verbatim */
    for (const YamlKeySpan& ok : old_keys) {
        if (emitted.count(ok.key)) continue;
        for (const std::string& l : ok.lines) merged.push_back(l);
    }
    return merged;
}

bool upsert_fleet_yaml(const std::string& fleet_path, const std::string& model_id,
                       const std::string& model_block, std::string* err_out,
                       bool force = false, std::string* report_out = nullptr,
                       const ContainerProfile* cp = nullptr) {
    std::ifstream in(fleet_path);
    if (!in) {
        *err_out = "could not open " + fleet_path;
        return false;
    }
    std::vector<std::string> lines;
    std::string line;
    while (std::getline(in, line)) lines.push_back(line);
    in.close();

    std::vector<std::string> blk_lines;
    {
        std::istringstream bs(model_block);
        std::string bl;
        while (std::getline(bs, bl)) blk_lines.push_back(bl);
    }

    int models_hdr = -1, groups_hdr = -1;
    int existing_start = -1, existing_end = -1;
    const std::string target_key = "  " + model_id + ":";
    for (int i = 0; i < (int)lines.size(); ++i) {
        const std::string& l = lines[(size_t)i];
        if (!l.empty() && !std::isspace((unsigned char)l[0])) {
            if (l.rfind("models:", 0) == 0) models_hdr = i;
            else if (l.rfind("groups:", 0) == 0) {
                if (existing_start >= 0 && existing_end < 0) existing_end = i;
                groups_hdr = i;
            } else if (existing_start >= 0 && existing_end < 0) {
                existing_end = i;
            }
            continue;
        }
        if (models_hdr >= 0 && groups_hdr < 0) {
            if (l.size() >= 3 && l[0] == ' ' && l[1] == ' ' && !std::isspace((unsigned char)l[2])) {
                if (existing_start >= 0 && existing_end < 0) existing_end = i;
                if (l.rfind(target_key, 0) == 0) existing_start = i;
            }
        }
    }
    if (existing_start >= 0 && existing_end < 0) existing_end = (int)lines.size();
    while (existing_end > existing_start + 1 && lines[(size_t)existing_end - 1].empty()) --existing_end;

    std::vector<std::string> out;
    if (existing_start >= 0) {
        /* The entry exists: merge, never clobber. Hand-validated values (kv-cache-dtype,
         * vision-tower-placement, priority, env-var model paths, display metadata) win over
         * anything the estimator derives — overwriting them silently is what starved the
         * production qwen38 KV cache. --force restores full replacement explicitly. */
        std::vector<std::string> old_blk;
        for (int i = existing_start; i < existing_end; ++i) old_blk.push_back(lines[(size_t)i]);
        while (!old_blk.empty() && old_blk.back().empty()) old_blk.pop_back();

        std::vector<std::string> entry_lines;
        if (force || parse_entry_keys(old_blk).empty()) {
            entry_lines = blk_lines;
            if (report_out) *report_out = "replaced existing entry in full (--force)";
        } else {
            int n_preserved = 0, n_added = 0;
            entry_lines = merge_entry_blocks(old_blk, blk_lines, &n_preserved, &n_added);
            if (report_out) {
                std::ostringstream rs;
                rs << "merged into existing entry: " << n_preserved << " hand-set key(s) preserved, "
                   << n_added << " missing key(s) filled";
                *report_out = rs.str();
            }
        }
        if (cp) refresh_prediction_metadata(entry_lines, *cp);
        for (int i = 0; i < existing_start; ++i) out.push_back(lines[(size_t)i]);
        for (const std::string& bl : entry_lines) out.push_back(bl);
        for (int i = existing_end; i < (int)lines.size(); ++i) out.push_back(lines[(size_t)i]);
    } else if (groups_hdr >= 0) {
        for (int i = 0; i < groups_hdr; ++i) out.push_back(lines[(size_t)i]);
        if (!out.empty() && !out.back().empty()) out.push_back("");
        for (const std::string& bl : blk_lines) out.push_back(bl);
        out.push_back("");
        for (int i = groups_hdr; i < (int)lines.size(); ++i) out.push_back(lines[(size_t)i]);
        if (report_out) *report_out = "added as a new fleet entry";
    } else {
        out = lines;
        if (!out.empty() && !out.back().empty()) out.push_back("");
        if (models_hdr < 0) out.push_back("models:");
        for (const std::string& bl : blk_lines) out.push_back(bl);
        if (report_out) *report_out = "added as a new fleet entry";
    }

    for (std::string& ol : out) {
        const size_t pos = ol.find("exclusive: [");
        if (pos == std::string::npos) continue;
        const size_t close = ol.find(']', pos);
        if (close == std::string::npos) continue;
        const std::string inner = ol.substr(pos + 12, close - (pos + 12));
        if (inner.find(model_id) == std::string::npos) {
            const std::string sep = inner.find_first_not_of(" \t") == std::string::npos ? "" : ", ";
            ol = ol.substr(0, close) + sep + model_id + ol.substr(close);
        }
        break;
    }

    const std::string tmp = fleet_path + ".tmp";
    std::ofstream wf(tmp);
    if (!wf) {
        *err_out = "could not write " + tmp;
        return false;
    }
    for (const std::string& ol : out) wf << ol << "\n";
    wf.close();
    if (!wf || std::rename(tmp.c_str(), fleet_path.c_str()) != 0) {
        std::remove(tmp.c_str());
        *err_out = "failed renaming updated fleet.yaml";
        return false;
    }
    return true;
}

int run_rad_tune_child(const char* argv0, const std::string& model, int64_t ctx, int seqs,
                       const std::string& kv) {
    std::string exe = "rad-tune";
    if (argv0) {
        std::string p(argv0);
        size_t sl = p.find_last_of('/');
        if (sl != std::string::npos) exe = p.substr(0, sl + 1) + "rad-tune";
    }
    const std::string kv_flag = (kv == "bf16") ? "bf16" : "i8";
    const std::string ctx_s = std::to_string(ctx);
    const std::string seq_s = std::to_string(seqs);
    const pid_t pid = fork();
    if (pid < 0) return -1;
    if (pid == 0) {
        const char* args[] = {
            exe.c_str(), "--cold-vram", "-m", model.c_str(), "--max-ctx", ctx_s.c_str(),
            "--max-seqs", seq_s.c_str(), "--kv-cache-dtype", kv_flag.c_str(), nullptr};
        execvp(exe.c_str(), const_cast<char* const*>(args));
        _exit(127);
    }
    int status = 0;
    if (waitpid(pid, &status, 0) < 0) return -1;
    return WIFEXITED(status) ? WEXITSTATUS(status) : 1;
}

}  /* namespace */

int main(int argc, char** argv) {
    std::string model, id_override, emit_yaml, fleet_yaml, profile = "agent";
    std::vector<std::string> aliases;
    int64_t req_ctx = 65536;
    double vram_gib_ov = -1.0, ram_gib_ov = -1.0;
    bool apply = false, force = false, tune_kernels = false, as_json = false;
    /* --persist-prefix-cache: the ONLY way prefix persistence is emitted. The engine
     * defaults it off for a reason: the file holds every conversation's token ids,
     * invertible to plaintext with the model vocab. Defaulting it ON in generated
     * configs would silently invert the engine's privacy posture. */
    bool persist_prefix_cache = false;

    for (int i = 1; i < argc; ++i) {
        std::string a = argv[i];
        auto next = [&](const char* w) { return rad_flag_value("rad-autotune", argc, argv, &i, w); };
        if (a == "-h" || a == "--help") { usage(); return 0; }
        else if (a == "-m" || a == "--model") model = next("--model");
        else if (a == "--id") id_override = next("--id");
        else if (a == "--aliases") aliases = rad_split_list(next("--aliases"));
        else if (a == "--target-ctx") req_ctx = rad_flag_int("rad-autotune", "--target-ctx", next("--target-ctx"), 1024, 1048576);
        else if (a == "--profile") profile = next("--profile");
        else if (a == "--vram-gib") vram_gib_ov = std::strtod(next("--vram-gib"), nullptr);
        else if (a == "--ram-gib") ram_gib_ov = std::strtod(next("--ram-gib"), nullptr);
        else if (a == "--emit-yaml") emit_yaml = next("--emit-yaml");
        else if (a == "--fleet-yaml") fleet_yaml = next("--fleet-yaml");
        else if (a == "--apply") apply = true;
        else if (a == "--persist-prefix-cache") persist_prefix_cache = true;
        else if (a == "--force") force = true;
        else if (a == "--tune-kernels") tune_kernels = true;
        else if (a == "--json") as_json = true;
        else if (!a.empty() && a[0] != '-' && model.empty()) model = a;
        else {
            std::fprintf(stderr, "rad-autotune: unrecognised argument '%s'\n", a.c_str());
            return 2;
        }
    }
    if (model.empty()) { usage(); return 2; }
    if (profile != "agent" && profile != "fast" && profile != "max-ctx") {
        std::fprintf(stderr, "rad-autotune: --profile must be agent, fast, or max-ctx\n");
        return 2;
    }

    RadFile f;
    if (f.open(model.c_str()) < 0) return 1;
    const ContainerMeta cm(f);
    const ContainerProfile cp = inspect_container(f, cm.meta, model, id_override);

    int64_t vram_mib = 16384;
    if (vram_gib_ov > 0.0) {
        vram_mib = (int64_t)std::llround(vram_gib_ov * 1024.0);
    } else {
        RadDeviceProps dp{};
        if (rad_dev_props(0, &dp) >= 0 && !dp.is_host_backend && dp.vram_bytes > 0)
            vram_mib = dp.vram_bytes / (1024ll * 1024ll);
    }
    const int64_t avail_ram_mib =
        ram_gib_ov > 0.0 ? (int64_t)std::llround(ram_gib_ov * 1024.0) : read_avail_ram_mib();

    const TunedPlan pl = synthesize_plan(cp, req_ctx, profile, vram_mib, avail_ram_mib, persist_prefix_cache, aliases);
    /* emit portable paths: a container inside RADIANCE_RAD_DIR is referenced by the env var,
     * not the mount point of the day — hardcoded /mnt paths are what broke the fleet every
     * time the drive mounted differently or not at all */
    std::string emit_model_path = model;
    if (const char* rad_dir = rad_env("RAD_DIR")) {
        const std::string rd = rad_dir;
        if (!rd.empty() && emit_model_path.rfind(rd + "/", 0) == 0) {
            emit_model_path = "${RADIANCE_RAD_DIR}/" + emit_model_path.substr(rd.size() + 1);
        }
    }
    const std::string block = render_model_block(cp, pl, emit_model_path);
    const std::string full_yaml = render_standalone_yaml(block);

    if (!emit_yaml.empty()) {
        std::ofstream wf(emit_yaml);
        if (!wf) {
            std::fprintf(stderr, "rad-autotune: failed writing %s\n", emit_yaml.c_str());
            return 1;
        }
        wf << full_yaml;
    }

    bool applied = false;
    if (apply) {
        if (fleet_yaml.empty()) {
            std::fprintf(stderr, "rad-autotune: --apply requires --fleet-yaml <path>\n");
            return 2;
        }
        std::string err, report;
        if (!upsert_fleet_yaml(fleet_yaml, cp.id, block, &err, force, &report, &cp)) {
            std::fprintf(stderr, "rad-autotune: %s\n", err.c_str());
            return 1;
        }
        applied = true;
        if (!report.empty()) std::printf("rad-autotune: %s\n", report.c_str());
        if (persist_prefix_cache)
            std::printf("rad-autotune: note: prefix persistence is ON — conversations are written to disk\n"
                        "rad-autotune:   as token ids invertible with the model vocab. Files are 0600 in\n"
                        "rad-autotune:   the state dir; exclude that dir from backups or drop the keys to opt out.\n");
    }

    int kernel_rc = 0;
    if (tune_kernels) {
        kernel_rc = run_rad_tune_child(argv[0], model, pl.target_ctx, pl.max_num_seqs, pl.kv_cache_dtype);
    }

    if (as_json) {
        std::printf(
            "{\n"
            "  \"id\": \"%s\",\n"
            "  \"arch\": \"%s\",\n"
            "  \"quant\": \"%s\",\n"
            "  \"placement\": \"%s\",\n"
            "  \"max_model_len\": %lld,\n"
            "  \"max_num_seqs\": %d,\n"
            "  \"kv_cache_dtype\": \"%s\",\n"
            "  \"est_vram_gib\": %.2f,\n"
            "  \"untuned_vram_gib\": %.2f,\n"
            "  \"vram_saved_gib\": %.2f,\n"
            "  \"vram_gib\": %.2f,\n"
            "  \"has_vision\": %s,\n"
            "  \"vision_in_ram\": %s,\n"
            "  \"has_drafter\": %s,\n"
            "  \"has_linear_attn\": %s,\n"
            "  \"kv_streaming\": %s,\n"
            "  \"cpu_tail_recommended\": %s,\n"
            "  \"reasoning_guard\": %s,\n"
            "  \"applied_fleet_yaml\": %s,\n"
            "  \"yaml_block\": \"%s\"\n"
            "}\n",
            json_escape(cp.id).c_str(), json_escape(cp.arch).c_str(), json_escape(cp.quant).c_str(),
            pl.placement.c_str(), (long long)pl.target_ctx, pl.max_num_seqs,
            pl.kv_cache_dtype.c_str(), pl.est_vram_gib, pl.untuned_vram_gib, pl.vram_saved_gib,
            (double)vram_mib / 1024.0,
            cp.has_vision ? "true" : "false", pl.vision_in_ram ? "true" : "false",
            cp.has_drafter ? "true" : "false", cp.has_linear_attn ? "true" : "false",
            pl.kv_streaming ? "true" : "false", pl.recommend_cpu_tail ? "true" : "false",
            pl.reasoning_effort.empty() ? "false" : "true", applied ? "true" : "false",
            json_escape(block).c_str());
    } else {
        std::printf("rad-autotune: %s (%s, %.2f GiB weights, est VRAM %.2f / %.2f GiB, saved %.2f GiB vs raw)%s\n",
                    cp.id.c_str(), pl.placement.c_str(), (double)cp.total_bytes / (1024.0 * 1024.0 * 1024.0),
                    pl.est_vram_gib, (double)vram_mib / 1024.0, pl.vram_saved_gib,
                    pl.recommend_cpu_tail ? " [recommend RADIANCE_CPU_TAIL=1]" : "");
        if (applied) std::printf("Updated fleet YAML: %s\n", fleet_yaml.c_str());
        if (!emit_yaml.empty()) std::printf("Wrote YAML: %s\n", emit_yaml.c_str());
        std::printf("\n%s", full_yaml.c_str());
    }
    return kernel_rc != 0 ? kernel_rc : 0;
}
