/* fleet/setup.cpp -- Unified Onboarding & Setup probe, recommender, and local harness wirer. */
#include "fleet/setup.h"

#include <algorithm>
#include <cctype>
#include <chrono>
#include <cmath>
#include <cstdlib>
#include <ctime>
#include <filesystem>
#include <fstream>
#include <sstream>
#include <sys/statvfs.h>
#include <unistd.h>
#include <vector>

namespace rad::fleet {

namespace fs = std::filesystem;

namespace {

std::string env_str(const char* name) {
    const char* v = std::getenv(name);
    return (v && *v) ? std::string(v) : std::string();
}

std::string resolve_state_dir() {
    if (const std::string s = env_str("EMPYREAN_STATE_DIR"); !s.empty()) return s;
    if (const std::string s = env_str("RADIANCE_STATE_DIR"); !s.empty()) return s;
    if (const std::string h = env_str("HOME"); !h.empty())
        return (fs::path(h) / ".cache" / "empyrean").string();
    return "/tmp/empyrean";
}

std::string setup_state_path() {
    return (fs::path(resolve_state_dir()) / "setup-state.json").string();
}

std::string utc_now_iso() {
    const std::time_t now = std::time(nullptr);
    std::tm utc{};
    gmtime_r(&now, &utc);
    char buf[64];
    std::snprintf(buf, sizeof(buf), "%04d-%02d-%02dT%02d:%02d:%02dZ",
                  utc.tm_year + 1900, utc.tm_mon + 1, utc.tm_mday,
                  utc.tm_hour, utc.tm_min, utc.tm_sec);
    return std::string(buf);
}

bool read_file_all(const std::string& path, std::string* out) {
    std::ifstream in(path, std::ios::binary);
    if (!in) return false;
    std::ostringstream ss;
    ss << in.rdbuf();
    *out = ss.str();
    return true;
}

bool atomic_write_file(const std::string& path, const std::string& content, std::string* err) {
    std::error_code ec;
    const fs::path p(path);
    if (p.has_parent_path()) fs::create_directories(p.parent_path(), ec);
    const std::string tmp = path + ".tmp";
    {
        std::ofstream out(tmp, std::ios::binary | std::ios::trunc);
        if (!out) {
            if (err) *err = "could not open temp file: " + tmp;
            return false;
        }
        out.write(content.data(), (std::streamsize)content.size());
        out.flush();
        if (!out) {
            fs::remove(tmp, ec);
            if (err) *err = "failed writing temp file: " + tmp;
            return false;
        }
    }
    fs::rename(tmp, path, ec);
    if (ec) {
        fs::remove(tmp, ec);
        if (err) *err = "failed replacing " + path + ": " + ec.message();
        return false;
    }
    return true;
}

void ensure_backup_once(const std::string& path) {
    std::error_code ec;
    if (!fs::exists(path, ec)) return;
    const std::string bak = path + ".bak-empyrean-setup";
    if (!fs::exists(bak, ec)) fs::copy_file(path, bak, fs::copy_options::none, ec);
}

std::string trim_ws(const std::string& s) {
    size_t a = 0;
    while (a < s.size() && (s[a] == ' ' || s[a] == '\t' || s[a] == '\r' || s[a] == '\n')) ++a;
    size_t b = s.size();
    while (b > a && (s[b - 1] == ' ' || s[b - 1] == '\t' || s[b - 1] == '\r' || s[b - 1] == '\n')) --b;
    return s.substr(a, b - a);
}

std::string to_lower(std::string s) {
    std::transform(s.begin(), s.end(), s.begin(), [](unsigned char c) { return (char)std::tolower(c); });
    return s;
}

std::vector<std::string> split_keep_nl(const std::string& text) {
    std::vector<std::string> lines;
    size_t pos = 0;
    while (pos < text.size()) {
        const size_t nl = text.find('\n', pos);
        if (nl == std::string::npos) {
            lines.push_back(text.substr(pos));
            break;
        }
        lines.push_back(text.substr(pos, nl - pos + 1));
        pos = nl + 1;
    }
    return lines;
}

std::string normalize_api_base(const std::string& raw) {
    std::string s = trim_ws(raw);
    while (!s.empty() && s.back() == '/') s.pop_back();
    if (s.empty()) return "";
    if (s.rfind("http://", 0) != 0 && s.rfind("https://", 0) != 0) s = "http://" + s;
    if (s.size() >= 3 && s.compare(s.size() - 3, 3, "/v1") == 0) return s;
    return s + "/v1";
}

std::string host_port_of(const std::string& base_url) {
    std::string s = base_url;
    const size_t scheme = s.find("://");
    if (scheme != std::string::npos) s = s.substr(scheme + 3);
    const size_t slash = s.find('/');
    if (slash != std::string::npos) s = s.substr(0, slash);
    return s;
}

std::string root_url_of(const std::string& base_url) {
    if (base_url.size() >= 3 && base_url.compare(base_url.size() - 3, 3, "/v1") == 0)
        return base_url.substr(0, base_url.size() - 3);
    return base_url;
}

bool safe_base_url(const std::string& u) {
    if (u.rfind("http://", 0) != 0 && u.rfind("https://", 0) != 0) return false;
    for (unsigned char c : u) {
        if (c < 0x20 || c == 0x7f || c == ' ' || c == '"' || c == '\'' || c == '\\' || c == '\n' || c == '\r')
            return false;
    }
    return true;
}

bool safe_model_id(const std::string& id) {
    if (id.empty() || id.size() > 128) return false;
    for (char c : id) {
        const bool ok = (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') ||
                        (c >= '0' && c <= '9') || c == '.' || c == '_' || c == '-' || c == ':';
        if (!ok) return false;
    }
    return true;
}

std::string read_cpu_model() {
    std::ifstream in("/proc/cpuinfo");
    std::string line;
    while (std::getline(in, line)) {
        if (line.rfind("model name", 0) == 0) {
            const size_t c = line.find(':');
            if (c != std::string::npos) return trim_ws(line.substr(c + 1));
        }
    }
    return "x86_64 CPU";
}

struct MemInfo {
    int64_t total_bytes = 0;
    int64_t avail_bytes = 0;
    int64_t swap_total_bytes = 0;
    int64_t swap_used_bytes = 0;
};

MemInfo read_meminfo() {
    MemInfo m;
    int64_t swap_free = 0;
    std::ifstream in("/proc/meminfo");
    std::string key;
    int64_t val = 0;
    std::string unit;
    while (in >> key >> val >> unit) {
        if (key == "MemTotal:") m.total_bytes = val * 1024;
        else if (key == "MemAvailable:") m.avail_bytes = val * 1024;
        else if (key == "SwapTotal:") m.swap_total_bytes = val * 1024;
        else if (key == "SwapFree:") swap_free = val * 1024;
    }
    if (m.swap_total_bytes > swap_free) m.swap_used_bytes = m.swap_total_bytes - swap_free;
    return m;
}

double free_disk_gib(const std::string& path) {
    struct statvfs st{};
    if (statvfs(path.c_str(), &st) != 0) return -1.0;
    const double bytes = (double)st.f_bavail * (double)st.f_frsize;
    return std::round((bytes / (1024.0 * 1024.0 * 1024.0)) * 10.0) / 10.0;
}

std::string detect_existing_url(const std::string& text) {
    const std::string low = to_lower(text);
    if (low.find("empyrean") == std::string::npos &&
        low.find(":8098") == std::string::npos &&
        low.find(":8443") == std::string::npos) {
        return "";
    }
    const auto lines = split_keep_nl(text);
    for (const std::string& l : lines) {
        if (l.find("http://") != std::string::npos || l.find("https://") != std::string::npos) {
            if (l.find(":8098") != std::string::npos || l.find(":8443") != std::string::npos) {
                const size_t p = l.find("http");
                if (p != std::string::npos) {
                    std::string u = l.substr(p);
                    const size_t end = u.find_first_of(" \t\r\n\"'");
                    if (end != std::string::npos) u = u.substr(0, end);
                    return u;
                }
            }
        }
    }
    return "empyrean";
}

bool exists_any(const std::vector<std::string>& paths, std::vector<std::string>* hits) {
    std::error_code ec;
    bool found = false;
    for (const std::string& p : paths) {
        if (fs::exists(p, ec)) {
            found = true;
            if (hits) hits->push_back(p);
        }
    }
    return found;
}

int strip_stale_context_cache(const std::string& cache_path, const std::string& base_url, bool dry_run) {
    std::string text;
    if (!read_file_all(cache_path, &text)) return 0;
    const std::string hp = host_port_of(base_url);
    const auto lines = split_keep_nl(text);
    std::string out;
    int removed = 0;
    bool skip_cont = false;
    for (const std::string& raw : lines) {
        if (skip_cont) {
            if (raw.rfind("    ", 0) == 0) continue;
            skip_cont = false;
        }
        if (raw.rfind("  ", 0) == 0 && raw.rfind("    ", 0) != 0) {
            const bool match = raw.find("@" + base_url) != std::string::npos ||
                               (!hp.empty() && raw.find("@" + hp) != std::string::npos) ||
                               raw.find(":8098") != std::string::npos ||
                               raw.find(":8443") != std::string::npos;
            if (match) {
                ++removed;
                skip_cont = true;
                continue;
            }
        }
        out += raw;
    }
    if (removed > 0 && !dry_run) atomic_write_file(cache_path, out, nullptr);
    return removed;
}

std::vector<std::string> build_empyrean_yaml_block(const std::string& base_url,
                                                   const std::string& model,
                                                   const json& models_list) {
    std::vector<std::string> out = {
        "  empyrean:\n",
        "    name: Empyrean Fleet\n",
        "    base_url: " + base_url + "\n",
        "    api_key: empyrean-keyless\n",
        "    default_model: " + model + "\n",
        "    models_discovered: true\n",
    };
    if (models_list.is_array() && !models_list.empty()) {
        out.push_back("    models:\n");
        for (const json& m : models_list) {
            if (!m.is_object() || !m.contains("id") || !m["id"].is_string()) continue;
            const std::string mid = m["id"].get<std::string>();
            int64_t ctx = 0;
            if (m.contains("max_model_len") && m["max_model_len"].is_number_integer())
                ctx = m["max_model_len"].get<int64_t>();
            else if (m.contains("context_length") && m["context_length"].is_number_integer())
                ctx = m["context_length"].get<int64_t>();
            if (ctx > 0)
                out.push_back("      " + mid + ": {context_length: " + std::to_string(ctx) + "}\n");
            else
                out.push_back("      " + mid + ": {}\n");
        }
    }
    return out;
}

/* Blank-line-safe line-aware YAML merger (same Hermes v1.0.8 logic verified on Skygyard). */
std::string merge_hermes_yaml(const std::string* existing,
                              const std::string& base_url,
                              const std::string& model,
                              const json& models_list,
                              bool local_aux) {
    const auto block = build_empyrean_yaml_block(base_url, model, models_list);
    if (!existing) {
        std::string out = "model:\n  default: \"" + model + "\"\n  provider: custom:empyrean\n  base_url: " +
                          base_url + "\n\nproviders:\n";
        for (const std::string& b : block) out += b;
        return out;
    }

    auto lines = split_keep_nl(*existing);
    std::string section;
    int providers_idx = -1;
    int emp_start = -1;
    int emp_end = -1;
    for (size_t i = 0; i < lines.size(); ++i) {
        const std::string& raw = lines[i];
        const std::string s = trim_ws(raw);
        if (s.empty() || s[0] == '#') continue;
        if (raw[0] != ' ' && raw[0] != '\t') {
            const std::string head = trim_ws(s.substr(0, s.find('#')));
            if (emp_start >= 0 && emp_end < 0) emp_end = (int)i;
            section = (!head.empty() && head.back() == ':') ? head.substr(0, head.size() - 1) : "";
            if (section == "providers") providers_idx = (int)i;
            continue;
        }
        if (section == "providers" && raw.rfind("  ", 0) == 0 && raw.rfind("    ", 0) != 0) {
            if (emp_start >= 0 && emp_end < 0) emp_end = (int)i;
            const std::string head = trim_ws(s.substr(0, s.find('#')));
            if (head == "empyrean:") emp_start = (int)i;
        }
    }
    if (emp_start >= 0 && emp_end < 0) emp_end = (int)lines.size();

    if (emp_start >= 0) {
        lines.erase(lines.begin() + emp_start, lines.begin() + emp_end);
        lines.insert(lines.begin() + emp_start, block.begin(), block.end());
    } else if (providers_idx >= 0) {
        lines.insert(lines.begin() + providers_idx + 1, block.begin(), block.end());
    } else {
        if (!lines.empty() && (lines.back().empty() || lines.back().back() != '\n'))
            lines.back().push_back('\n');
        lines.push_back("\n");
        lines.push_back("providers:\n");
        lines.insert(lines.end(), block.begin(), block.end());
    }

    int model_idx = -1;
    bool in_model = false;
    bool in_aux = false;
    bool in_aux_comp = false;
    bool seen_default = false, seen_provider = false, seen_base = false;
    for (size_t i = 0; i < lines.size(); ++i) {
        const std::string& raw = lines[i];
        const std::string s = trim_ws(raw);
        if (s.empty() || s[0] == '#') continue;
        if (raw[0] != ' ' && raw[0] != '\t') {
            const std::string head = trim_ws(s.substr(0, s.find('#')));
            in_model = (head == "model:");
            if (in_model) model_idx = (int)i;
            in_aux = (head == "auxiliary:");
            in_aux_comp = false;
            continue;
        }
        if (in_model && raw.rfind("  ", 0) == 0 && raw.rfind("    ", 0) != 0) {
            const size_t colon = s.find(':');
            if (colon != std::string::npos) {
                const std::string key = trim_ws(s.substr(0, colon));
                if (key == "default") {
                    lines[i] = "  default: \"" + model + "\"\n";
                    seen_default = true;
                } else if (key == "provider") {
                    lines[i] = "  provider: custom:empyrean\n";
                    seen_provider = true;
                } else if (key == "base_url") {
                    lines[i] = "  base_url: " + base_url + "\n";
                    seen_base = true;
                }
            }
        }
        if (in_aux && raw.rfind("  ", 0) == 0 && raw.rfind("    ", 0) != 0) {
            const std::string head = trim_ws(s.substr(0, s.find('#')));
            in_aux_comp = (head == "compression:");
            continue;
        }
        if (local_aux && in_aux_comp && raw.rfind("    ", 0) == 0 && raw.rfind("      ", 0) != 0) {
            const size_t colon = s.find(':');
            if (colon != std::string::npos) {
                const std::string key = trim_ws(s.substr(0, colon));
                if (key == "provider") lines[i] = "    provider: custom:empyrean\n";
                /* Canonical model id, never a role alias: a fresh fleet may have no
                 * virtual pool named fast/active, so the aux path must be served. */
                else if (key == "model") lines[i] = "    model: " + model + "\n";
                else if (key == "base_url") lines[i] = "    base_url: " + base_url + "\n";
            }
        }
    }

    if (model_idx >= 0) {
        std::vector<std::string> add;
        if (!seen_default) add.push_back("  default: \"" + model + "\"\n");
        if (!seen_provider) add.push_back("  provider: custom:empyrean\n");
        if (!seen_base) add.push_back("  base_url: " + base_url + "\n");
        if (!add.empty()) lines.insert(lines.begin() + model_idx + 1, add.begin(), add.end());
    } else {
        std::vector<std::string> head = {
            "model:\n",
            "  default: \"" + model + "\"\n",
            "  provider: custom:empyrean\n",
            "  base_url: " + base_url + "\n",
            "\n",
        };
        lines.insert(lines.begin(), head.begin(), head.end());
    }

    std::string out;
    for (const std::string& l : lines) out += l;
    return out;
}

std::string merge_aider_yaml(const std::string* existing, const std::string& base_url, const std::string& model) {
    const std::string root = root_url_of(base_url);
    const std::vector<std::pair<std::string, std::string>> wanted = {
        { "openai-api-base", root },
        { "openai-api-key", "empyrean-keyless" },
        { "model", "openai/" + model },
    };
    if (!existing) {
        std::string out;
        for (const auto& [k, v] : wanted) out += k + ": " + v + "\n";
        return out;
    }
    auto lines = split_keep_nl(*existing);
    std::vector<bool> seen(wanted.size(), false);
    for (std::string& raw : lines) {
        const std::string s = trim_ws(raw);
        if (s.empty() || s[0] == '#') continue;
        if (raw[0] == ' ' || raw[0] == '\t') continue;
        const size_t colon = s.find(':');
        if (colon == std::string::npos) continue;
        const std::string key = trim_ws(s.substr(0, colon));
        for (size_t i = 0; i < wanted.size(); ++i) {
            if (key == wanted[i].first) {
                raw = key + ": " + wanted[i].second + "\n";
                seen[i] = true;
            }
        }
    }
    if (!lines.empty() && (lines.back().empty() || lines.back().back() != '\n'))
        lines.back().push_back('\n');
    for (size_t i = 0; i < wanted.size(); ++i) {
        if (!seen[i]) lines.push_back(wanted[i].first + ": " + wanted[i].second + "\n");
    }
    std::string out;
    for (const std::string& l : lines) out += l;
    return out;
}

json probe_local_harnesses(const std::string& default_base_url) {
    const std::string home = env_str("HOME");
    const std::string root = root_url_of(default_base_url);
    auto hp = [&](const std::string& rel) { return home.empty() ? rel : (fs::path(home) / rel).string(); };

    struct Spec {
        const char* id;
        const char* name;
        std::vector<std::string> evidence;
        std::string config_path;
        bool auto_wire;
        std::string kind;
        std::string snippet;
    };

    const std::vector<Spec> specs = {
        { "hermes", "Hermes Agent", { hp(".hermes/config.yaml"), hp(".local/bin/hermes") },
          hp(".hermes/config.yaml"), true, "agent", "provider: custom:empyrean" },
        { "omh", "Oh My Hermes (OMH)", { hp(".hermes/profiles/omh-tui/config.yaml"), hp(".local/bin/omh") },
          hp(".hermes/profiles/omh-tui/config.yaml"), true, "agent", "provider: custom:empyrean" },
        { "opencode", "OpenCode", { hp(".config/opencode/opencode.json"), hp(".config/opencode"), hp(".opencode/bin/opencode") },
          hp(".config/opencode/opencode.json"), true, "editor", "provider.empyrean (@ai-sdk/openai-compatible)" },
        { "aider", "Aider", { hp(".aider.conf.yml"), hp(".local/bin/aider") },
          hp(".aider.conf.yml"), true, "cli", "openai-api-base: " + root },
        { "claude_code", "Claude Code", { hp(".claude"), hp(".claude.json"), hp(".local/bin/claude") },
          hp(".claude.json"), false, "agent", "export ANTHROPIC_BASE_URL=" + root },
        { "codex", "Codex CLI", { hp(".codex"), hp(".codex/config.toml"), hp(".local/bin/codex") },
          hp(".codex/config.toml"), false, "agent", "export OPENAI_BASE_URL=" + default_base_url },
        { "continue", "Continue.dev", { hp(".continue"), hp(".continue/config.json") },
          hp(".continue/config.json"), false, "editor", "apiBase: " + default_base_url },
    };

    json arr = json::array();
    for (const Spec& sp : specs) {
        std::vector<std::string> hits;
        const bool detected = exists_any(sp.evidence, &hits);
        std::string current_url;
        std::string content;
        if (detected && read_file_all(sp.config_path, &content))
            current_url = detect_existing_url(content);
        arr.push_back({
            { "id", sp.id },
            { "name", sp.name },
            { "kind", sp.kind },
            { "detected", detected },
            { "auto_wire", sp.auto_wire },
            { "config_path", sp.config_path },
            { "wired", !current_url.empty() },
            { "current_url", current_url },
            { "evidence", hits },
            { "snippet", sp.snippet },
        });
    }
    return arr;
}

json probe_model_sources() {
    const std::string home = env_str("HOME");
    if (home.empty()) return json::array();
    struct Src { const char* id; const char* name; std::string path; };
    const std::vector<Src> srcs = {
        { "hf_cache", "Hugging Face Cache", (fs::path(home) / ".cache/huggingface").string() },
        { "lmstudio", "LM Studio Models", (fs::path(home) / ".lmstudio").string() },
        { "ollama", "Ollama Models", (fs::path(home) / ".ollama").string() },
        { "empyrean_fast", "Empyrean Fast Tier", (fs::path(home) / ".local/share/empyrean/fast").string() },
    };
    json out = json::array();
    std::error_code ec;
    for (const auto& s : srcs) {
        if (fs::exists(s.path, ec)) {
            out.push_back({ { "id", s.id }, { "name", s.name }, { "path", s.path } });
        }
    }
    return out;
}

std::string classify_role(const std::string& id) {
    const std::string low = to_lower(id);
    if (low.find("qwen4") != std::string::npos || low.find("qwen3.8-27b") != std::string::npos ||
        low.find("muse-glimmer") != std::string::npos) {
        return low.find("uncensored") != std::string::npos ? "flagship-uncensored" : "flagship";
    }
    if (low.find("uncensored") != std::string::npos || low.find("abliterated") != std::string::npos)
        return "uncensored";
    if (low.find("tts") != std::string::npos) return "tts";
    if (low.find("minicpm") != std::string::npos || low.find("lfm3") != std::string::npos ||
        low.find("spark") != std::string::npos || low.find("nanbeige") != std::string::npos)
        return "fast";
    return "general";
}

json build_starter_catalog(double vram_gib) {
    json out = json::array();
    if (vram_gib >= 24.0) {
        out.push_back({ { "repo", "StillDeadcode/qwen4-35b-a3b-iq8r-rtn" }, { "name", "Qwen 4 35B-A3B IQ8R" }, { "role", "flagship-moe" }, { "why", "Fits high-VRAM cards comfortably with long context and fast decode" } });
        out.push_back({ { "repo", "StillDeadcode/qwen3.8-27b-iq8r-dflash" }, { "name", "Qwen 3.8 27B IQ8R + DFlash2" }, { "role", "flagship-dense" }, { "why", "All-VRAM dense powerhouse with vision & speculative decoding" } });
        out.push_back({ { "repo", "Danielkgr/Muse-Glimmer-1.5-30B-Uncensored-IQ4R-Radiance" }, { "name", "Muse Glimmer 1.5 30B IQ4R" }, { "role", "uncensored-dense" }, { "why", "Runs fully resident on 24–32 GiB without PCIe layer offload" } });
    } else if (vram_gib >= 14.0) {
        out.push_back({ { "repo", "gostar77/qwen4-35b-a3b-iq5r-df2" }, { "name", "Qwen 4 35B-A3B IQ5R + DFlash2" }, { "role", "flagship-moe" }, { "why", "Best 16 GiB daily driver — sparse MoE hits 90+ tok/s at up to 192K ctx" } });
        out.push_back({ { "repo", "StillDeadcode/qwen3.8-27b-iqr-v4" }, { "name", "Qwen 3.8 27B IQR-V4" }, { "role", "flagship-dense" }, { "why", "Highest dense coding quality that fits in 16 GiB VRAM" } });
        out.push_back({ { "repo", "gostar77/muse-glimmer-30b-iq4r-s-v4-radiance" }, { "name", "Muse Glimmer 30B IQ4R-S-V4" }, { "role", "compact-30b" }, { "why", "Tighter 17.8 GiB pack with less host spill than full 22.4 GiB IQ4R" } });
        out.push_back({ { "repo", "StillDeadcode/minicpm5-2b-iq8r" }, { "name", "MiniCPM5 2B IQ8R" }, { "role", "fast-aux" }, { "why", "Tiny sub-second helper for compression, routing, and titles" } });
    } else {
        out.push_back({ { "repo", "StillDeadcode/minicpm5-2b-iq8r" }, { "name", "MiniCPM5 2B IQ8R" }, { "role", "fast-aux" }, { "why", "Fits easily inside 8–12 GiB VRAM with generous context" } });
        out.push_back({ { "repo", "StillDeadcode/ling-3.0-tiny-iq8r" }, { "name", "Ling 3.0 Tiny IQ8R" }, { "role", "general" }, { "why", "Hybrid attention keeps KV footprint tiny on 12 GiB cards" } });
        out.push_back({ { "repo", "gostar77/spark-x2.6-4b-radiance" }, { "name", "Spark X2.6 4B + DSpark" }, { "role", "reasoning" }, { "why", "Strong compact reasoning with speculative speedup" } });
    }
    return out;
}

}  // namespace

json load_setup_state() {
    std::string raw;
    if (read_file_all(setup_state_path(), &raw)) {
        const json j = json::parse(raw, nullptr, false);
        if (j.is_object()) {
            return {
                { "completed", j.value("completed", false) },
                { "completed_at", j.value("completed_at", std::string("")) },
                { "wired_harnesses", j.contains("wired_harnesses") && j["wired_harnesses"].is_array() ? j["wired_harnesses"] : json::array() },
                { "applied_defaults", j.value("applied_defaults", false) },
            };
        }
    }
    return {
        { "completed", false },
        { "completed_at", "" },
        { "wired_harnesses", json::array() },
        { "applied_defaults", false },
    };
}

bool save_setup_state(const json& state, std::string* err) {
    return atomic_write_file(setup_state_path(), state.dump(2) + "\n", err);
}

json build_setup_report(const json& fleet_status,
                        const json& access_facts,
                        const json& settings_models,
                        const json& telemetry_status,
                        const std::string& default_ttl) {
    const std::string home = env_str("HOME");
    const MemInfo mem = read_meminfo();
    const double disk_free_gib = free_disk_gib(home.empty() ? "/" : home);
    std::error_code ec;
    const bool has_kfd = fs::exists("/dev/kfd", ec);
    /* ROCm is not always /opt/rocm: TheRock wheels and other relocatable SDKs surface through
     * ROCM_PATH or a CMAKE_PREFIX_PATH entry. Any of them is a real SDK for our purposes. */
    auto is_rocm_root = [](const std::string& p) {
        if (p.empty()) return false;
        std::error_code e2;
        return fs::exists(fs::path(p) / "lib", e2) || fs::exists(fs::path(p) / "include", e2) ||
               fs::exists(p, e2);
    };
    bool has_rocm = fs::exists("/opt/rocm", ec);
    if (!has_rocm) {
        const std::string rocm_path = env_str("ROCM_PATH");
        if (is_rocm_root(rocm_path)) has_rocm = true;
    }
    if (!has_rocm) {
        const std::string cprefix = env_str("CMAKE_PREFIX_PATH");
        size_t pos = 0;
        while (!has_rocm && pos <= cprefix.size()) {
            const size_t sep = cprefix.find(':', pos);
            const std::string entry = cprefix.substr(pos, sep == std::string::npos ? std::string::npos : sep - pos);
            if (entry.find("rocm") != std::string::npos && is_rocm_root(entry)) has_rocm = true;
            if (sep == std::string::npos) break;
            pos = sep + 1;
        }
    }
    if (!has_rocm) {
        /* Last resort: ROCm's own tooling on PATH (TheRock ships `rocm-sdk`; HIP installs
         * ship `hipconfig`) is itself evidence the SDK exists somewhere relocatable. */
        const std::string path_env = env_str("PATH");
        const char* tools[] = { "rocm-sdk", "hipconfig" };
        size_t pos = 0;
        while (!has_rocm && pos <= path_env.size()) {
            const size_t sep = path_env.find(':', pos);
            const std::string dir = path_env.substr(pos, sep == std::string::npos ? std::string::npos : sep - pos);
            for (const char* tool : tools) {
                std::error_code e3;
                if (fs::exists(fs::path(dir) / tool, e3)) { has_rocm = true; break; }
            }
            if (sep == std::string::npos) break;
            pos = sep + 1;
        }
    }
    const long ncpu = sysconf(_SC_NPROCESSORS_ONLN);

    json gpu = json::object();
    double vram_total_gib = 0.0;
    double vram_free_gib = 0.0;
    if (fleet_status.contains("cards") && fleet_status["cards"].is_array() && !fleet_status["cards"].empty()) {
        const json& c0 = fleet_status["cards"][0];
        const int64_t vt = c0.value("vram_bytes", (int64_t)0);
        const int64_t vf = c0.value("free_bytes", (int64_t)0);
        vram_total_gib = vt > 0 ? std::round((double)vt / (1024.0 * 1024.0 * 1024.0) * 100.0) / 100.0 : 0.0;
        vram_free_gib = vf > 0 ? std::round((double)vf / (1024.0 * 1024.0 * 1024.0) * 100.0) / 100.0 : 0.0;
        gpu = {
            { "name", c0.value("name", std::string("AMD GPU")) },
            { "arch", c0.value("arch", std::string("")) },
            { "vram_total_bytes", vt },
            { "vram_free_bytes", vf },
            { "vram_used_bytes", std::max<int64_t>(0, vt - vf) },
            { "vram_total_gib", vram_total_gib },
            { "vram_free_gib", vram_free_gib },
            { "temp_c", c0.contains("temp_c") ? c0["temp_c"] : json(nullptr) },
            { "power_w", c0.contains("power_w") ? c0["power_w"] : json(nullptr) },
            { "sclk_mhz", c0.contains("sclk_mhz") ? c0["sclk_mhz"] : json(nullptr) },
            { "mclk_mhz", c0.contains("mclk_mhz") ? c0["mclk_mhz"] : json(nullptr) },
            { "busy", c0.contains("busy") ? c0["busy"] : json(nullptr) },
        };
    }

    const double ram_total_gib = mem.total_bytes > 0 ? std::round((double)mem.total_bytes / (1024.0 * 1024.0 * 1024.0) * 10.0) / 10.0 : 0.0;
    const double ram_avail_gib = mem.avail_bytes > 0 ? std::round((double)mem.avail_bytes / (1024.0 * 1024.0 * 1024.0) * 10.0) / 10.0 : 0.0;
    const double swap_used_gib = mem.swap_used_bytes > 0 ? std::round((double)mem.swap_used_bytes / (1024.0 * 1024.0 * 1024.0) * 10.0) / 10.0 : 0.0;

    std::string tier = "Entry (8-12 GiB)";
    std::string tier_id = "entry";
    if (vram_total_gib >= 40.0) { tier = "Workstation (48+ GiB)"; tier_id = "workstation"; }
    else if (vram_total_gib >= 22.0) { tier = "Enthusiast (24-32 GiB)"; tier_id = "enthusiast"; }
    else if (vram_total_gib >= 14.0) { tier = "Sweet Spot (16 GiB)"; tier_id = "sweet-spot"; }

    const int port = access_facts.value("port", 8098);
    const std::string local_base = "http://127.0.0.1:" + std::to_string(port) + "/v1";
    const json harnesses = probe_local_harnesses(local_base);
    bool any_harness_wired = false;
    for (const json& h : harnesses) {
        if (h.value("wired", false)) any_harness_wired = true;
    }

    const int64_t rec_ctx = vram_total_gib >= 24.0 ? 196608 : (vram_total_gib >= 14.0 ? 131072 : 65536);
    const std::string rec_kv = vram_total_gib >= 30.0 ? "bf16" : "i8";
    const int64_t rec_host_hr = ram_total_gib >= 48.0 ? 8192 : 6144;

    json installed = json::array();
    bool any_placeholder = false;
    if (settings_models.is_array()) {
        for (const json& m : settings_models) {
            if (!m.is_object() || !m.contains("id") || !m["id"].is_string()) continue;
            const std::string mid = m["id"].get<std::string>();
            const std::string mfile = m.value("model", std::string(""));
            /* The starter template ships one placeholder entry so a fresh install validates.
             * It is not a usable model: keep it out of the installed list and flag first run. */
            if (mid == "example-placeholder" || mfile.find("REPLACE-ME.rad") != std::string::npos) {
                any_placeholder = true;
                continue;
            }
            const int64_t mctx = m.value("max_model_len", (int64_t)0);
            const std::string placement = m.value("placement", std::string("auto"));
            const std::string role = classify_role(mid);
            installed.push_back({
                { "id", mid },
                { "role", role },
                { "placement", placement },
                { "max_model_len", mctx },
                { "kv_cache_dtype", m.value("kv_cache_dtype", std::string("i8")) },
                { "ctx_upgrade_hint", (mctx > 0 && mctx < rec_ctx && role != "tts") ? json(rec_ctx) : json(nullptr) },
            });
        }
    }

    json notices = json::array();
    if (any_placeholder && installed.empty())
        notices.push_back({ { "level", "warn" }, { "code", "placeholder_model" }, { "message", "No real models installed — fleet.yaml only has the example-placeholder entry. Run 'empyrean init' or 'empyrean add <hf-repo-or-path>' to install your first model." } });
    else if (any_placeholder)
        notices.push_back({ { "level", "info" }, { "code", "placeholder_model" }, { "message", "The example-placeholder entry is still listed in fleet.yaml and has no model file — remove it once your first model is installed." } });
    if (!has_kfd)
        notices.push_back({ { "level", "bad" }, { "code", "no_kfd" }, { "message", "/dev/kfd is missing — add your user to the render and video groups for ROCm GPU access." } });
    if (!has_rocm)
        notices.push_back({ { "level", "warn" }, { "code", "no_rocm" }, { "message", "No ROCm SDK found (/opt/rocm, $ROCM_PATH, CMAKE_PREFIX_PATH, or rocm-sdk/hipconfig on PATH) — ensure AMD ROCm runtime libraries are installed." } });
    if (disk_free_gib >= 0.0 && disk_free_gib < 20.0)
        notices.push_back({ { "level", "warn" }, { "code", "low_disk" }, { "message", "Low free disk on $HOME (<20 GiB). Model weights and prefix caches can fill disks quickly." } });
    if (swap_used_gib >= 2.0)
        notices.push_back({ { "level", "info" }, { "code", "swap_in_use" }, { "message", "Swap is in use (" + std::to_string((int)std::round(swap_used_gib)) + " GiB). Closing heavy desktop apps keeps pinned host pools snappy." } });
    if (access_facts.value("wildcard", false))
        notices.push_back({ { "level", "info" }, { "code", "firewall_hint" }, { "message", "LAN bind is active on port " + std::to_string(port) + ". If remote machines time out, allow TCP " + std::to_string(port) + " in ufw for your LAN/Tailscale subnets." } });

    json remote_cmds = json::array();
    std::string mdns_host = access_facts.value("hostname", std::string(""));
    mdns_host = to_lower(trim_ws(mdns_host));
    if (mdns_host.size() >= 6 && mdns_host.compare(mdns_host.size() - 6, 6, ".local") == 0)
        mdns_host = mdns_host.substr(0, mdns_host.size() - 6);
    if (!mdns_host.empty()) {
        const std::string u = "http://" + mdns_host + ".local:" + std::to_string(port);
        remote_cmds.push_back({ { "label", "LAN (mDNS, DHCP-proof)" }, { "base_url", u + "/v1" }, { "command", "curl -fsSL " + u + "/connect.sh | bash" } });
    }
    if (access_facts.contains("lan_addresses") && access_facts["lan_addresses"].is_array()) {
        for (const json& addr : access_facts["lan_addresses"]) {
            if (!addr.is_string()) continue;
            const std::string ip = addr.get<std::string>();
            if (ip.rfind("172.17.", 0) == 0 || ip.rfind("100.", 0) == 0) continue;
            const std::string u = "http://" + ip + ":" + std::to_string(port);
            remote_cmds.push_back({ { "label", "LAN (Direct IP)" }, { "base_url", u + "/v1" }, { "command", "curl -fsSL " + u + "/connect.sh | bash" } });
            break;
        }
    }
    if (access_facts.contains("allow_hosts") && access_facts["allow_hosts"].is_array()) {
        for (const json& ah : access_facts["allow_hosts"]) {
            if (!ah.is_string()) continue;
            const std::string h = ah.get<std::string>();
            if (h.find(".ts.net") != std::string::npos) {
                const std::string u = "https://" + h + ":8443";
                remote_cmds.push_back({ { "label", "Tailscale HTTPS" }, { "base_url", u + "/v1" }, { "command", "curl -fsSL " + u + "/connect.sh | bash" } });
                break;
            }
        }
    }

    const json state = load_setup_state();
    const bool hw_ok = has_kfd && vram_total_gib > 0.0;
    const bool models_ready = !installed.empty();
    const bool ttl_safe = (default_ttl == "0");
    const bool tel_on = telemetry_status.value("enabled", false);

    return {
        { "state", state },
        { "hardware", {
            { "tier", tier },
            { "tier_id", tier_id },
            { "gpu", std::move(gpu) },
            { "cpu_model", read_cpu_model() },
            { "cpu_cores", ncpu > 0 ? (int64_t)ncpu : (int64_t)0 },
            { "ram_total_bytes", mem.total_bytes },
            { "ram_avail_bytes", mem.avail_bytes },
            { "ram_total_gib", ram_total_gib },
            { "ram_avail_gib", ram_avail_gib },
            { "swap_used_gib", swap_used_gib },
            { "disk_free_gib", disk_free_gib },
            { "has_kfd", has_kfd },
            { "has_rocm", has_rocm },
        } },
        { "recommendations", {
            { "default_ttl", "0" },
            { "kv_cache_dtype", rec_kv },
            { "max_model_len_target", rec_ctx },
            { "host_headroom_mib", rec_host_hr },
            { "telemetry_enabled", true },
            { "starter_catalog", build_starter_catalog(vram_total_gib) },
        } },
        { "installed_models", std::move(installed) },
        { "harnesses", std::move(harnesses) },
        { "model_sources", probe_model_sources() },
        { "remote_commands", std::move(remote_cmds) },
        { "notices", std::move(notices) },
        { "default_ttl", default_ttl },
        { "telemetry", telemetry_status },
        { "checklist", {
            { "hardware_ok", hw_ok },
            { "engine_healthy", true },
            { "models_ready", models_ready },
            { "ttl_safe", ttl_safe },
            { "harness_wired", any_harness_wired },
            { "telemetry_on", tel_on },
            { "completed", state.value("completed", false) },
        } },
    };
}

json wire_local_harnesses(const json& req,
                          const json& models_list,
                          const std::string& default_base_url) {
    const std::string home = env_str("HOME");
    auto hp = [&](const std::string& rel) { return home.empty() ? rel : (fs::path(home) / rel).string(); };

    const bool dry_run = req.value("dry_run", false);
    const bool local_aux = req.value("local_aux", false);
    const std::string base_url = normalize_api_base(req.value("base_url", default_base_url));
    if (!safe_base_url(base_url))
        return { { "ok", false }, { "error", "invalid base_url (must be http:// or https://)" } };

    /* The fleet publishes canonical model ids only. Default to the first installed model when
     * the caller names none, and refuse a name the fleet does not serve (a stale role alias such
     * as "active") with a valid example, instead of writing a harness config that fails every
     * request. */
    const std::string requested = req.value("model", std::string(""));
    std::string first_model;
    bool requested_served = false;
    if (models_list.is_array()) {
        for (const json& m : models_list) {
            if (!m.is_object() || !m.contains("id") || !m["id"].is_string()) continue;
            const std::string id = m["id"].get<std::string>();
            if (id.empty()) continue;
            if (first_model.empty()) first_model = id;
            if (id == requested) requested_served = true;
        }
    }
    const std::string model = requested.empty() ? first_model : requested;
    if (model.empty())
        return { { "ok", false }, { "error", "no models are installed — add a model before wiring harnesses" } };
    if (!safe_model_id(model))
        return { { "ok", false }, { "error", "invalid model id" } };
    if (!requested.empty() && !requested_served)
        return { { "ok", false }, { "error", "model '" + requested + "' is not served by this fleet; use one of the installed models (for example '" + first_model + "')" } };

    std::vector<std::string> targets;
    if (req.contains("harnesses") && req["harnesses"].is_array()) {
        for (const json& h : req["harnesses"])
            if (h.is_string()) targets.push_back(h.get<std::string>());
    }
    if (targets.empty()) {
        const json scanned = probe_local_harnesses(default_base_url);
        for (const json& h : scanned) {
            if (h.value("detected", false) && h.value("auto_wire", false))
                targets.push_back(h.value("id", std::string("")));
        }
    }

    json results = json::array();
    std::vector<std::string> wired_now;
    for (const std::string& id : targets) {
        if (id == "hermes" || id == "omh") {
            const std::string cfg_path = (id == "hermes")
                ? hp(".hermes/config.yaml")
                : hp(".hermes/profiles/omh-tui/config.yaml");
            const std::string cache_path = (id == "hermes")
                ? hp(".hermes/context_length_cache.yaml")
                : hp(".hermes/profiles/omh-tui/context_length_cache.yaml");
            std::string existing;
            const bool had = read_file_all(cfg_path, &existing);
            const std::string merged = merge_hermes_yaml(had ? &existing : nullptr, base_url, model, models_list, local_aux);
            int cleared = 0;
            std::string werr;
            bool ok = true;
            if (!dry_run) {
                if (had) ensure_backup_once(cfg_path);
                ok = atomic_write_file(cfg_path, merged, &werr);
                if (ok) {
                    cleared = strip_stale_context_cache(cache_path, base_url, false);
                    wired_now.push_back(id);
                }
            } else {
                cleared = strip_stale_context_cache(cache_path, base_url, true);
            }
            results.push_back({
                { "id", id },
                { "ok", ok },
                { "config_path", cfg_path },
                { "cleared_cache_entries", cleared },
                { "dry_run", dry_run },
                { "message", ok ? (dry_run ? "Would write Hermes v1.0.8 custom:empyrean config" : "Updated with backup + cleared stale context cache") : werr },
            });
        } else if (id == "opencode") {
            const std::string cfg_path = hp(".config/opencode/opencode.json");
            std::string existing;
            const bool had = read_file_all(cfg_path, &existing);
            json doc = json::object();
            if (had) {
                const json parsed = json::parse(existing, nullptr, false);
                if (parsed.is_object()) doc = parsed;
            }
            if (!doc.contains("provider") || !doc["provider"].is_object()) doc["provider"] = json::object();
            json ms = json::object();
            if (models_list.is_array()) {
                for (const json& m : models_list) {
                    if (m.is_object() && m.contains("id") && m["id"].is_string()) {
                        const std::string mid = m["id"].get<std::string>();
                        ms[mid] = { { "name", mid + " (empyrean)" } };
                    }
                }
            } else {
                ms[model] = { { "name", model + " (empyrean)" } };
            }
            doc["provider"]["empyrean"] = {
                { "npm", "@ai-sdk/openai-compatible" },
                { "name", "Empyrean Fleet" },
                { "options", { { "baseURL", base_url } } },
                { "models", std::move(ms) },
            };
            /* Fill only an absent model or replace our own stale empyrean/<alias> pick;
             * a model from another provider is the operator's choice and stays. */
            const bool no_model = !doc.contains("model") || !doc["model"].is_string();
            const bool stale_own = !no_model && doc["model"].get<std::string>().rfind("empyrean/", 0) == 0;
            if (no_model || stale_own) doc["model"] = "empyrean/" + model;
            std::string werr;
            bool ok = true;
            if (!dry_run) {
                if (had) ensure_backup_once(cfg_path);
                ok = atomic_write_file(cfg_path, doc.dump(2) + "\n", &werr);
                if (ok) wired_now.push_back(id);
            }
            results.push_back({
                { "id", id },
                { "ok", ok },
                { "config_path", cfg_path },
                { "dry_run", dry_run },
                { "message", ok ? (dry_run ? "Would update provider.empyrean" : "Updated opencode.json with backup") : werr },
            });
        } else if (id == "aider") {
            const std::string cfg_path = hp(".aider.conf.yml");
            std::string existing;
            const bool had = read_file_all(cfg_path, &existing);
            const std::string merged = merge_aider_yaml(had ? &existing : nullptr, base_url, model);
            std::string werr;
            bool ok = true;
            if (!dry_run) {
                if (had) ensure_backup_once(cfg_path);
                ok = atomic_write_file(cfg_path, merged, &werr);
                if (ok) wired_now.push_back(id);
            }
            results.push_back({
                { "id", id },
                { "ok", ok },
                { "config_path", cfg_path },
                { "dry_run", dry_run },
                { "message", ok ? (dry_run ? "Would update .aider.conf.yml" : "Updated .aider.conf.yml with backup") : werr },
            });
        } else {
            results.push_back({
                { "id", id },
                { "ok", false },
                { "dry_run", dry_run },
                { "message", "unsupported or manual-snippet harness" },
            });
        }
    }

    if (!dry_run && !wired_now.empty()) {
        json st = load_setup_state();
        std::vector<std::string> merged_ids;
        if (st.contains("wired_harnesses") && st["wired_harnesses"].is_array()) {
            for (const json& x : st["wired_harnesses"])
                if (x.is_string()) merged_ids.push_back(x.get<std::string>());
        }
        for (const std::string& wid : wired_now) {
            if (std::find(merged_ids.begin(), merged_ids.end(), wid) == merged_ids.end())
                merged_ids.push_back(wid);
        }
        st["wired_harnesses"] = merged_ids;
        save_setup_state(st, nullptr);
    }

    return {
        { "ok", true },
        { "dry_run", dry_run },
        { "base_url", base_url },
        { "model", model },
        { "results", std::move(results) },
    };
}

}  // namespace rad::fleet
