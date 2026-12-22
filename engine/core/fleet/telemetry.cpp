/* fleet/telemetry.cpp -- Local-only alpha-tester telemetry collector. */
#include "fleet/telemetry.h"

#include <algorithm>
#include <chrono>
#include <cmath>
#include <cstdlib>
#include <ctime>
#include <deque>
#include <filesystem>
#include <fstream>
#include <map>
#include <sstream>
#include <vector>

namespace rad::fleet {

namespace fs = std::filesystem;

namespace {

constexpr uint64_t kMaxEventsFileBytes = 25ULL * 1024ULL * 1024ULL;
constexpr int      kMaxRotatedFiles = 4;
constexpr size_t   kMaxSummaryLines = 100000;

double now_unix() {
    using namespace std::chrono;
    return duration<double>(system_clock::now().time_since_epoch()).count();
}

std::string format_iso_utc(double unix_s) {
    const std::time_t tt = (std::time_t)std::floor(unix_s);
    std::tm utc{};
    gmtime_r(&tt, &utc);
    char buf[32];
    std::snprintf(buf, sizeof(buf), "%04d-%02d-%02dT%02d:%02d:%02dZ",
                  utc.tm_year + 1900, utc.tm_mon + 1, utc.tm_mday,
                  utc.tm_hour, utc.tm_min, utc.tm_sec);
    return std::string(buf);
}

std::string sanitize_tester(const std::string& raw) {
    std::string out;
    out.reserve(std::min<size_t>(raw.size(), 32));
    for (char c : raw) {
        const bool ok = (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') ||
                        (c >= '0' && c <= '9') || c == '.' || c == '_' || c == '-';
        if (ok) out.push_back(c);
        if (out.size() >= 32) break;
    }
    return out.empty() ? "alpha-01" : out;
}

std::string truncate_str(const std::string& s, size_t max_len) {
    if (s.size() <= max_len) return s;
    return s.substr(0, max_len);
}

double round2(double v) {
    return std::isfinite(v) ? std::round(v * 100.0) / 100.0 : 0.0;
}

double round3(double v) {
    return std::isfinite(v) ? std::round(v * 1000.0) / 1000.0 : 0.0;
}

double percentile(std::vector<double> vals, double p) {
    if (vals.empty()) return 0.0;
    std::sort(vals.begin(), vals.end());
    const double idx = std::clamp(p, 0.0, 1.0) * (double)(vals.size() - 1);
    const size_t lo = (size_t)std::floor(idx);
    const size_t hi = (size_t)std::ceil(idx);
    const double frac = idx - (double)lo;
    return vals[lo] * (1.0 - frac) + vals[hi] * frac;
}

std::string env_str(const char* name) {
    const char* v = std::getenv(name);
    return (v && *v) ? std::string(v) : std::string();
}

std::string resolve_telemetry_dir() {
    if (const std::string d = env_str("EMPYREAN_TELEMETRY_DIR"); !d.empty()) return d;
    if (const std::string s = env_str("EMPYREAN_STATE_DIR"); !s.empty())
        return (fs::path(s) / "telemetry").string();
    if (const std::string s = env_str("RADIANCE_STATE_DIR"); !s.empty())
        return (fs::path(s) / "telemetry").string();
    if (const std::string h = env_str("HOME"); !h.empty())
        return (fs::path(h) / ".cache" / "empyrean" / "telemetry").string();
    return "/tmp/empyrean-telemetry";
}

double num_or(const json& o, const char* key, double fallback = 0.0) {
    if (!o.is_object()) return fallback;
    const auto it = o.find(key);
    if (it == o.end() || !it->is_number()) return fallback;
    const double v = it->get<double>();
    return std::isfinite(v) ? v : fallback;
}

bool has_pos_num(const json& o, const char* key, double* out) {
    if (!o.is_object()) return false;
    const auto it = o.find(key);
    if (it == o.end() || !it->is_number()) return false;
    const double v = it->get<double>();
    if (!std::isfinite(v) || v <= 0.0) return false;
    *out = v;
    return true;
}

bool has_fin_num(const json& o, const char* key, double* out) {
    if (!o.is_object()) return false;
    const auto it = o.find(key);
    if (it == o.end() || !it->is_number()) return false;
    const double v = it->get<double>();
    if (!std::isfinite(v)) return false;
    *out = v;
    return true;
}

std::string str_or(const json& o, const char* key, const std::string& fallback = "") {
    if (!o.is_object()) return fallback;
    const auto it = o.find(key);
    if (it == o.end() || !it->is_string()) return fallback;
    return it->get<std::string>();
}

}  // namespace

void AlphaTelemetry::init() {
    std::lock_guard<std::mutex> lk(mu_);
    dir_ = resolve_telemetry_dir();
    events_path_ = (fs::path(dir_) / "alpha-events.jsonl").string();
    config_path_ = (fs::path(dir_) / "config.json").string();
    std::error_code ec;
    fs::create_directories(dir_, ec);
    enabled_ = true;
    sample_interval_s_ = 60;
    tester_id_ = "alpha-01";
    const std::string env_en = env_str("EMPYREAN_TELEMETRY");
    if (env_en == "0" || env_en == "false" || env_en == "off") enabled_ = false;
    load_config_locked();
    refresh_file_stats_locked();
    initialized_ = true;
}

void AlphaTelemetry::load_config_locked() {
    std::ifstream in(config_path_, std::ios::binary);
    if (!in) return;
    std::ostringstream ss;
    ss << in.rdbuf();
    const json j = json::parse(ss.str(), nullptr, false);
    if (!j.is_object()) return;
    if (j.contains("enabled") && j["enabled"].is_boolean())
        enabled_ = j["enabled"].get<bool>();
    if (j.contains("sample_interval_s") && j["sample_interval_s"].is_number_integer())
        sample_interval_s_ = std::clamp(j["sample_interval_s"].get<int>(), 15, 300);
    if (j.contains("tester_id") && j["tester_id"].is_string())
        tester_id_ = sanitize_tester(j["tester_id"].get<std::string>());
}

void AlphaTelemetry::save_config_locked() const {
    if (dir_.empty()) return;
    std::error_code ec;
    fs::create_directories(dir_, ec);
    const json j = {
        { "enabled", enabled_ },
        { "tester_id", tester_id_ },
        { "sample_interval_s", sample_interval_s_ },
    };
    const std::string tmp = config_path_ + ".tmp";
    {
        std::ofstream out(tmp, std::ios::binary | std::ios::trunc);
        if (!out) return;
        const std::string body = j.dump(2) + "\n";
        out.write(body.data(), (std::streamsize)body.size());
        out.flush();
    }
    fs::rename(tmp, config_path_, ec);
    if (ec) fs::remove(tmp, ec);
}

bool AlphaTelemetry::enabled() const {
    std::lock_guard<std::mutex> lk(mu_);
    return enabled_;
}

int AlphaTelemetry::sample_interval_s() const {
    std::lock_guard<std::mutex> lk(mu_);
    return sample_interval_s_;
}

std::string AlphaTelemetry::tester_id() const {
    std::lock_guard<std::mutex> lk(mu_);
    return tester_id_;
}

void AlphaTelemetry::rotate_if_needed_locked() {
    std::error_code ec;
    if (!fs::exists(events_path_, ec)) return;
    const uint64_t sz = fs::file_size(events_path_, ec);
    if (ec || sz < kMaxEventsFileBytes) return;
    for (int i = kMaxRotatedFiles; i >= 1; --i) {
        const fs::path dst = fs::path(dir_) / ("alpha-events." + std::to_string(i) + ".jsonl");
        if (i == kMaxRotatedFiles) {
            fs::remove(dst, ec);
        } else {
            const fs::path src = fs::path(dir_) / ("alpha-events." + std::to_string(i) + ".jsonl");
            const fs::path nxt = fs::path(dir_) / ("alpha-events." + std::to_string(i + 1) + ".jsonl");
            if (fs::exists(src, ec)) fs::rename(src, nxt, ec);
        }
    }
    fs::rename(events_path_, fs::path(dir_) / "alpha-events.1.jsonl", ec);
    events_count_ = 0;
    bytes_count_ = 0;
    ++rotated_files_;
}

void AlphaTelemetry::refresh_file_stats_locked() const {
    events_count_ = 0;
    bytes_count_ = 0;
    rotated_files_ = 0;
    if (dir_.empty()) return;
    std::error_code ec;
    for (int i = 1; i <= kMaxRotatedFiles; ++i) {
        const fs::path p = fs::path(dir_) / ("alpha-events." + std::to_string(i) + ".jsonl");
        if (fs::exists(p, ec)) {
            ++rotated_files_;
            bytes_count_ += fs::file_size(p, ec);
        }
    }
    if (fs::exists(events_path_, ec)) {
        bytes_count_ += fs::file_size(events_path_, ec);
        std::ifstream in(events_path_, std::ios::binary);
        std::string line;
        while (std::getline(in, line))
            if (!line.empty()) ++events_count_;
    }
}

void AlphaTelemetry::append_event_locked(const std::string& type, const json& payload) {
    if (!initialized_) return;
    std::error_code ec;
    fs::create_directories(dir_, ec);
    rotate_if_needed_locked();
    const double ts = now_unix();
    json ev = payload.is_object() ? payload : json::object();
    ev["ts"] = round3(ts);
    ev["iso"] = format_iso_utc(ts);
    ev["type"] = type;
    ev["version"] = version_;
    ev["tester"] = tester_id_;
    const std::string line = ev.dump() + "\n";
    std::ofstream out(events_path_, std::ios::binary | std::ios::app);
    if (!out) return;
    out.write(line.data(), (std::streamsize)line.size());
    out.flush();
    ++events_count_;
    bytes_count_ += (uint64_t)line.size();
}

void AlphaTelemetry::record_session_start(const std::string& version, const json& hw_summary) {
    std::lock_guard<std::mutex> lk(mu_);
    if (!version.empty()) version_ = version;
    if (!enabled_) return;
    json p = hw_summary.is_object() ? hw_summary : json::object();
    append_event_locked("session_start", p);
}

void AlphaTelemetry::record_request(const std::string& model, const json& req_fields) {
    std::lock_guard<std::mutex> lk(mu_);
    if (!enabled_) return;
    json p = req_fields.is_object() ? req_fields : json::object();
    p["model"] = model;
    append_event_locked("request", p);
}

void AlphaTelemetry::record_lifecycle(const std::string& model, const std::string& from_state,
                                      const std::string& to_state, double load_s,
                                      int64_t vram_bytes, const std::string& error) {
    std::lock_guard<std::mutex> lk(mu_);
    if (!enabled_) return;
    json p = {
        { "model", model },
        { "from", from_state },
        { "to", to_state },
    };
    if (load_s > 0.0 && std::isfinite(load_s)) p["load_s"] = round2(load_s);
    if (vram_bytes > 0) p["vram_bytes"] = vram_bytes;
    if (!error.empty()) p["error"] = truncate_str(error, 240);
    append_event_locked("model_lifecycle", p);
}

void AlphaTelemetry::record_heartbeat(const json& hb) {
    std::lock_guard<std::mutex> lk(mu_);
    if (!enabled_) return;
    append_event_locked("heartbeat", hb.is_object() ? hb : json::object());
}

void AlphaTelemetry::record_setting_change(const std::string& model, const json& changes) {
    std::lock_guard<std::mutex> lk(mu_);
    if (!enabled_) return;
    json p = {
        { "changes", changes.is_object() ? changes : json::object() },
    };
    if (!model.empty()) p["model"] = model;
    append_event_locked("setting_change", p);
}

void AlphaTelemetry::record_feedback(const std::string& rating, const std::string& tag,
                                     const std::string& model, const std::string& note) {
    std::lock_guard<std::mutex> lk(mu_);
    json p = {
        { "rating", truncate_str(rating.empty() ? "note" : rating, 24) },
        { "tag", truncate_str(tag.empty() ? "general" : tag, 32) },
        { "note", truncate_str(note, 500) },
    };
    if (!model.empty()) p["model"] = truncate_str(model, 128);
    append_event_locked("feedback", p);
}

bool AlphaTelemetry::configure(const json& patch, std::string* err) {
    std::lock_guard<std::mutex> lk(mu_);
    if (!patch.is_object()) {
        if (err) *err = "expected a JSON object";
        return false;
    }
    if (patch.contains("enabled")) {
        if (!patch["enabled"].is_boolean()) {
            if (err) *err = "enabled must be a boolean";
            return false;
        }
        enabled_ = patch["enabled"].get<bool>();
    }
    if (patch.contains("sample_interval_s")) {
        if (!patch["sample_interval_s"].is_number_integer()) {
            if (err) *err = "sample_interval_s must be an integer (15..300)";
            return false;
        }
        sample_interval_s_ = std::clamp(patch["sample_interval_s"].get<int>(), 15, 300);
    }
    if (patch.contains("tester_id")) {
        if (!patch["tester_id"].is_string()) {
            if (err) *err = "tester_id must be a string";
            return false;
        }
        tester_id_ = sanitize_tester(patch["tester_id"].get<std::string>());
    }
    save_config_locked();
    return true;
}

json AlphaTelemetry::status_json() const {
    std::lock_guard<std::mutex> lk(mu_);
    return {
        { "enabled", enabled_ },
        { "tester_id", tester_id_ },
        { "sample_interval_s", sample_interval_s_ },
        { "dir", dir_ },
        { "path", events_path_ },
        { "events", events_count_ },
        { "bytes", bytes_count_ },
        { "rotated_files", rotated_files_ },
        { "privacy", "local-only, no prompts or keys" },
    };
}

json AlphaTelemetry::summary_json() const {
    std::lock_guard<std::mutex> lk(mu_);

    struct ModelAgg {
        int64_t requests = 0;
        int64_t output_tokens = 0;
        std::vector<double> decode_tps;
        double ttft_sum = 0.0;
        int64_t ttft_n = 0;
        double cache_pct_sum = 0.0;
        int64_t cache_pct_n = 0;
        double ctx_pct_sum = 0.0;
        int64_t ctx_pct_n = 0;
        int64_t max_ctx_tokens = 0;
        double draft_sum = 0.0;
        int64_t draft_n = 0;
        double exp_sum = 0.0;
        int64_t exp_n = 0;
        int64_t loads = 0;
        double load_s_sum = 0.0;
        int64_t load_s_n = 0;
        int64_t failures = 0;
    };

    std::vector<fs::path> files;
    std::error_code ec;
    for (int i = kMaxRotatedFiles; i >= 1; --i) {
        const fs::path p = fs::path(dir_) / ("alpha-events." + std::to_string(i) + ".jsonl");
        if (fs::exists(p, ec)) files.push_back(p);
    }
    if (fs::exists(events_path_, ec)) files.push_back(events_path_);

    double first_ts = 0.0, last_ts = 0.0;
    int64_t sessions = 0, total_events = 0, requests = 0;
    int64_t total_prompt = 0, total_output = 0, total_cached = 0;
    int64_t loads = 0, failures = 0, setting_changes = 0, feedback_count = 0;
    std::map<std::string, ModelAgg> by_model;
    std::deque<json> recent_errors;
    std::deque<json> recent_feedback;
    std::deque<json> recent_events;

    size_t lines_read = 0;
    for (const auto& fp : files) {
        std::ifstream in(fp, std::ios::binary);
        if (!in) continue;
        std::string line;
        while (lines_read < kMaxSummaryLines && std::getline(in, line)) {
            if (line.empty()) continue;
            ++lines_read;
            const json ev = json::parse(line, nullptr, false);
            if (!ev.is_object()) continue;
            ++total_events;
            const double ts = num_or(ev, "ts", 0.0);
            if (ts > 0.0) {
                if (first_ts == 0.0 || ts < first_ts) first_ts = ts;
                if (ts > last_ts) last_ts = ts;
            }
            recent_events.push_back(ev);
            if (recent_events.size() > 25) recent_events.pop_front();

            const std::string type = str_or(ev, "type");
            const std::string model = str_or(ev, "model");
            if (type == "session_start") {
                ++sessions;
            } else if (type == "request") {
                ++requests;
                const int64_t pt = (int64_t)std::llround(num_or(ev, "prompt_tokens"));
                const int64_t ct = (int64_t)std::llround(num_or(ev, "cached_tokens"));
                const int64_t ot = (int64_t)std::llround(num_or(ev, "output_tokens"));
                const int64_t ctx = (int64_t)std::llround(num_or(ev, "ctx_tokens"));
                total_prompt += pt;
                total_cached += ct;
                total_output += ot;
                ModelAgg& a = by_model[model.empty() ? "unknown" : model];
                ++a.requests;
                a.output_tokens += ot;
                if (ctx > a.max_ctx_tokens) a.max_ctx_tokens = ctx;
                double v = 0.0;
                if (has_pos_num(ev, "decode_tps", &v)) a.decode_tps.push_back(v);
                if (has_pos_num(ev, "ttft_s", &v)) { a.ttft_sum += v; ++a.ttft_n; }
                if (pt > 0) {
                    a.cache_pct_sum += 100.0 * std::clamp((double)ct / (double)pt, 0.0, 1.0);
                    ++a.cache_pct_n;
                }
                if (has_fin_num(ev, "ctx_util_pct", &v) && v >= 0.0) {
                    a.ctx_pct_sum += v;
                    ++a.ctx_pct_n;
                }
                if (has_fin_num(ev, "draft_accept_rate", &v) && v >= 0.0) {
                    a.draft_sum += (v <= 1.0 ? v * 100.0 : v);
                    ++a.draft_n;
                }
                if (has_fin_num(ev, "exp_hit_rate", &v) && v >= 0.0) {
                    a.exp_sum += (v <= 1.0 ? v * 100.0 : v);
                    ++a.exp_n;
                }
            } else if (type == "model_lifecycle") {
                const std::string to = str_or(ev, "to");
                ModelAgg& a = by_model[model.empty() ? "unknown" : model];
                if (to == "resident") {
                    ++loads;
                    ++a.loads;
                    double ls = 0.0;
                    if (has_pos_num(ev, "load_s", &ls)) {
                        a.load_s_sum += ls;
                        ++a.load_s_n;
                    }
                } else if (to == "failed") {
                    ++failures;
                    ++a.failures;
                    recent_errors.push_back(ev);
                    if (recent_errors.size() > 15) recent_errors.pop_front();
                }
            } else if (type == "setting_change") {
                ++setting_changes;
            } else if (type == "feedback") {
                ++feedback_count;
                recent_feedback.push_back(ev);
                if (recent_feedback.size() > 25) recent_feedback.pop_front();
            }
        }
    }

    std::vector<json> model_rows;
    model_rows.reserve(by_model.size());
    for (const auto& [id, a] : by_model) {
        double avg_tps = 0.0;
        if (!a.decode_tps.empty()) {
            double s = 0.0;
            for (double x : a.decode_tps) s += x;
            avg_tps = s / (double)a.decode_tps.size();
        }
        model_rows.push_back({
            { "id", id },
            { "requests", a.requests },
            { "output_tokens", a.output_tokens },
            { "avg_decode_tps", round2(avg_tps) },
            { "p50_decode_tps", round2(percentile(a.decode_tps, 0.50)) },
            { "p95_decode_tps", round2(percentile(a.decode_tps, 0.95)) },
            { "avg_ttft_s", round3(a.ttft_n ? a.ttft_sum / (double)a.ttft_n : 0.0) },
            { "avg_cache_hit_pct", round2(a.cache_pct_n ? a.cache_pct_sum / (double)a.cache_pct_n : 0.0) },
            { "avg_ctx_util_pct", round2(a.ctx_pct_n ? a.ctx_pct_sum / (double)a.ctx_pct_n : 0.0) },
            { "max_ctx_tokens", a.max_ctx_tokens },
            { "avg_draft_accept_pct", round2(a.draft_n ? a.draft_sum / (double)a.draft_n : 0.0) },
            { "avg_exp_hit_pct", round2(a.exp_n ? a.exp_sum / (double)a.exp_n : 0.0) },
            { "loads", a.loads },
            { "avg_load_s", round2(a.load_s_n ? a.load_s_sum / (double)a.load_s_n : 0.0) },
            { "failures", a.failures },
        });
    }
    std::sort(model_rows.begin(), model_rows.end(), [](const json& a, const json& b) {
        const int64_t ra = (int64_t)num_or(a, "requests");
        const int64_t rb = (int64_t)num_or(b, "requests");
        if (ra != rb) return ra > rb;
        return str_or(a, "id") < str_or(b, "id");
    });

    json models_arr = json::array();
    for (auto& r : model_rows) models_arr.push_back(std::move(r));

    json errs_arr = json::array();
    for (auto it = recent_errors.rbegin(); it != recent_errors.rend(); ++it) errs_arr.push_back(*it);
    json fb_arr = json::array();
    for (auto it = recent_feedback.rbegin(); it != recent_feedback.rend(); ++it) fb_arr.push_back(*it);
    json ev_arr = json::array();
    for (auto it = recent_events.rbegin(); it != recent_events.rend(); ++it) ev_arr.push_back(*it);

    return {
        { "config", {
            { "enabled", enabled_ },
            { "tester_id", tester_id_ },
            { "sample_interval_s", sample_interval_s_ },
            { "dir", dir_ },
            { "path", events_path_ },
            { "events", events_count_ },
            { "bytes", bytes_count_ },
            { "rotated_files", rotated_files_ },
            { "privacy", "local-only, no prompts or keys" },
        } },
        { "window", {
            { "first_ts", round3(first_ts) },
            { "last_ts", round3(last_ts) },
            { "sessions", sessions },
            { "total_events", total_events },
            { "requests", requests },
            { "total_prompt_tokens", total_prompt },
            { "total_output_tokens", total_output },
            { "total_cached_tokens", total_cached },
            { "loads", loads },
            { "failures", failures },
            { "setting_changes", setting_changes },
            { "feedback_count", feedback_count },
        } },
        { "models", std::move(models_arr) },
        { "recent_errors", std::move(errs_arr) },
        { "recent_feedback", std::move(fb_arr) },
        { "recent_events", std::move(ev_arr) },
    };
}

std::string AlphaTelemetry::read_raw_jsonl() const {
    std::lock_guard<std::mutex> lk(mu_);
    std::ostringstream out;
    std::error_code ec;
    for (int i = kMaxRotatedFiles; i >= 1; --i) {
        const fs::path p = fs::path(dir_) / ("alpha-events." + std::to_string(i) + ".jsonl");
        if (!fs::exists(p, ec)) continue;
        std::ifstream in(p, std::ios::binary);
        if (in) out << in.rdbuf();
    }
    if (fs::exists(events_path_, ec)) {
        std::ifstream in(events_path_, std::ios::binary);
        if (in) out << in.rdbuf();
    }
    return out.str();
}

void AlphaTelemetry::clear() {
    std::lock_guard<std::mutex> lk(mu_);
    std::error_code ec;
    for (int i = 1; i <= kMaxRotatedFiles; ++i)
        fs::remove(fs::path(dir_) / ("alpha-events." + std::to_string(i) + ".jsonl"), ec);
    if (!events_path_.empty()) fs::remove(events_path_, ec);
    events_count_ = 0;
    bytes_count_ = 0;
    rotated_files_ = 0;
}

}  // namespace rad::fleet
