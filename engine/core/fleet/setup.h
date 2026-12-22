/* fleet/setup.h -- Unified Onboarding & Setup probe, recommender, and local harness wirer. */
#pragma once

#include "util/json.h"

#include <string>

namespace rad::fleet {

using json = rad::Json;

/* Persistent setup state stored in $EMPYREAN_STATE_DIR/setup-state.json. */
json load_setup_state();
bool save_setup_state(const json& state, std::string* err = nullptr);

/* Build complete onboarding report: live hardware, tier recommendations, installed models,
 * starter catalog, local harness scan, remote 1-liners, notices, and readiness checklist. */
json build_setup_report(const json& fleet_status,
                        const json& access_facts,
                        const json& settings_models,
                        const json& telemetry_status,
                        const std::string& default_ttl);

/* Wire selected local harnesses (hermes, omh, opencode, aider) cleanly with backups and
 * blank-line-safe YAML surgery (same Hermes v1.0.8 schema verified on Skygyard). */
json wire_local_harnesses(const json& req,
                          const json& models_list,
                          const std::string& default_base_url);

}  // namespace rad::fleet
