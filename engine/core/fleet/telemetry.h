/* fleet/telemetry.h -- Local-only alpha-tester telemetry collector (zero prompts/keys/IPs).
 *
 * Writes compact structured JSONL events to:
 *   1. $EMPYREAN_TELEMETRY_DIR
 *   2. $EMPYREAN_STATE_DIR/telemetry  (or $RADIANCE_STATE_DIR/telemetry)
 *   3. $HOME/.cache/empyrean/telemetry  (fallback /tmp/empyrean-telemetry)
 *
 * Privacy invariant: NEVER stores prompt text, completions, system prompts, API keys, or client IPs.
 * Only numeric timings, token counts, hardware/memory counters, lifecycle events, setting deltas,
 * and explicit operator feedback notes.
 */
#pragma once

#include "util/json.h"

#include <cstdint>
#include <mutex>
#include <string>

namespace rad::fleet {

using json = rad::Json;

class AlphaTelemetry {
public:
    AlphaTelemetry() = default;

    /* Resolve storage directory, load persisted config.json, and initialize counters. */
    void init();

    bool enabled() const;
    int  sample_interval_s() const;
    std::string tester_id() const;

    /* Event recorders (all thread-safe, no-op when disabled except explicit feedback). */
    void record_session_start(const std::string& version, const json& hw_summary);
    void record_request(const std::string& model, const json& req_fields);
    void record_lifecycle(const std::string& model, const std::string& from_state,
                          const std::string& to_state, double load_s, int64_t vram_bytes,
                          const std::string& error);
    void record_heartbeat(const json& hb);
    void record_setting_change(const std::string& model, const json& changes);
    void record_feedback(const std::string& rating, const std::string& tag,
                         const std::string& model, const std::string& note);

    /* Update enabled, tester_id, sample_interval_s and persist config.json atomically. */
    bool configure(const json& patch, std::string* err);

    /* Status metadata for GET /admin/settings. */
    json status_json() const;

    /* Aggregated alpha-tester digest for GET /admin/telemetry and summary export. */
    json summary_json() const;

    /* Raw alpha-events.jsonl content for GET /admin/telemetry/export. */
    std::string read_raw_jsonl() const;

    /* Truncate/remove alpha-events*.jsonl and reset live counters. */
    void clear();

private:
    void load_config_locked();
    void save_config_locked() const;
    void append_event_locked(const std::string& type, const json& payload);
    void rotate_if_needed_locked();
    void refresh_file_stats_locked() const;

    mutable std::mutex mu_;
    bool        initialized_ = false;
    bool        enabled_ = true;
    int         sample_interval_s_ = 60;
    std::string tester_id_ = "alpha-01";
    std::string version_ = "empyrean";
    std::string dir_;
    std::string events_path_;
    std::string config_path_;
    mutable uint64_t events_count_ = 0;
    mutable uint64_t bytes_count_ = 0;
    mutable int      rotated_files_ = 0;
};

}  // namespace rad::fleet
