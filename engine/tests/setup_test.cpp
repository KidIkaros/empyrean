/* setup_test.cpp -- setup's harness wiring chooses canonical model ids.
 *
 * The fleet publishes canonical ids only (role aliases removed 2026-12-19): wiring a harness
 * must default to the first installed model, accept a named model the fleet serves, and refuse
 * a name it does not serve — instead of writing a harness config that fails every request.
 */
#include "rad_test.h"

#include "fleet/setup.h"
#include "util/json.h"

#include <cstdlib>
#include <filesystem>
#include <fstream>
#include <sstream>
#include <string>

using namespace rad;
using json = rad::Json;

namespace {

/* Point HOME at a private directory for one case; restore it on exit. */
struct TempHome {
    std::string dir, old, old_state;
    bool had_old = false;
    bool had_state = false;
    TempHome() {
        dir = radtest::make_tmp_dir("setup-home");
        const char* h = ::getenv("HOME");
        had_old = h != nullptr;
        old = h ? h : "";
        ::setenv("HOME", dir.c_str(), 1);
        const char* s = ::getenv("EMPYREAN_STATE_DIR");
        had_state = s != nullptr;
        old_state = s ? s : "";
        ::setenv("EMPYREAN_STATE_DIR", (dir + "/.cache/empyrean").c_str(), 1);
    }
    ~TempHome() {
        if (had_old) ::setenv("HOME", old.c_str(), 1);
        else ::unsetenv("HOME");
        if (had_state) ::setenv("EMPYREAN_STATE_DIR", old_state.c_str(), 1);
        else ::unsetenv("EMPYREAN_STATE_DIR");
    }
};

void write_text(const std::string& path, const std::string& text) {
    std::filesystem::create_directories(std::filesystem::path(path).parent_path());
    std::ofstream out(path, std::ios::binary | std::ios::trunc);
    out << text;
}

std::string read_text(const std::string& path) {
    std::ifstream in(path, std::ios::binary);
    std::stringstream ss;
    ss << in.rdbuf();
    return ss.str();
}

json models_two() {
    return json::array({
        json{ { "id", "qwen-a" }, { "max_model_len", 4096 } },
        json{ { "id", "gemma-b" } },
    });
}

json wire_req(const std::string& model) {
    json req = json{ { "dry_run", true }, { "harnesses", json::array({ "hermes" }) } };
    if (!model.empty()) req["model"] = model;
    return req;
}

}  // namespace

TEST(wire_defaults_to_first_installed_model_when_no_model_is_named) {
    TempHome home;
    const json res = fleet::wire_local_harnesses(wire_req(""), models_two(), "http://127.0.0.1:8098/v1");
    CHECK(res.value("ok", false));
    CHECK_EQ(res.value("model", std::string("")), std::string("qwen-a"));
}

TEST(wire_accepts_an_explicit_model_that_is_served) {
    TempHome home;
    const json res = fleet::wire_local_harnesses(wire_req("gemma-b"), models_two(), "http://127.0.0.1:8098/v1");
    CHECK(res.value("ok", false));
    CHECK_EQ(res.value("model", std::string("")), std::string("gemma-b"));
}

TEST(wire_refuses_a_stale_alias_that_the_fleet_does_not_serve) {
    TempHome home;
    const json res = fleet::wire_local_harnesses(wire_req("active"), models_two(), "http://127.0.0.1:8098/v1");
    CHECK(!res.value("ok", true));
    const std::string err = res.value("error", std::string(""));
    CHECK(err.find("not served") != std::string::npos);
    CHECK(err.find("qwen-a") != std::string::npos);
}

/* Real writes with no alias pools in the model list: stale role aliases in existing
 * Hermes/Aider/OpenCode configs are replaced by the canonical model id, the aux path
 * uses that same id (never `fast`), backups are kept, and the state records the harnesses. */
TEST(wire_rewrites_real_harness_configs_with_canonical_ids_and_no_alias_pools) {
    TempHome home;
    write_text(home.dir + "/.hermes/config.yaml",
        "model:\n"
        "  default: active\n"
        "  provider: custom:empyrean\n"
        "  base_url: http://old.example:8098/v1\n"
        "auxiliary:\n"
        "  compression:\n"
        "    provider: custom:empyrean\n"
        "    model: fast\n"
        "    base_url: http://old.example:8098/v1\n"
        "providers:\n"
        "  empyrean:\n"
        "    default_model: active\n"
        "    models:\n"
        "      active: {}\n");
    write_text(home.dir + "/.aider.conf.yml", "model: openai/active\n");
    write_text(home.dir + "/.config/opencode/opencode.json",
        "{\"model\":\"empyrean/active\",\"provider\":{}}\n");

    json req = json{ { "harnesses", json::array({ "hermes", "aider", "opencode" }) },
                     { "local_aux", true } };
    const json res = fleet::wire_local_harnesses(req, models_two(), "http://127.0.0.1:8098/v1");
    CHECK(res.value("ok", false));
    CHECK_EQ(res.value("model", std::string("")), std::string("qwen-a"));
    REQUIRE_EQ(res["results"].size(), (size_t)3);
    for (const json& r : res["results"]) CHECK(r.value("ok", false));

    const std::string hermes = read_text(home.dir + "/.hermes/config.yaml");
    CHECK(hermes.find("default: \"qwen-a\"") != std::string::npos);
    CHECK(hermes.find("    model: qwen-a\n") != std::string::npos);
    CHECK(hermes.find("qwen-a:") != std::string::npos);
    CHECK(hermes.find("gemma-b:") != std::string::npos);
    CHECK(hermes.find("active") == std::string::npos);
    CHECK(hermes.find("fast") == std::string::npos);
    CHECK(std::filesystem::exists(home.dir + "/.hermes/config.yaml.bak-empyrean-setup"));

    const std::string aider = read_text(home.dir + "/.aider.conf.yml");
    CHECK(aider.find("model: openai/qwen-a\n") != std::string::npos);
    CHECK(aider.find("active") == std::string::npos);

    const json opencode = json::parse(read_text(home.dir + "/.config/opencode/opencode.json"), nullptr, false);
    REQUIRE(opencode.is_object());
    CHECK_EQ(opencode.value("model", std::string("")), std::string("empyrean/qwen-a"));
    const json& models = opencode["provider"]["empyrean"]["models"];
    CHECK(models.contains("qwen-a"));
    CHECK(models.contains("gemma-b"));
    CHECK(!models.contains("active"));

    const json state = json::parse(read_text(home.dir + "/.cache/empyrean/setup-state.json"), nullptr, false);
    REQUIRE(state.is_object());
    REQUIRE(state.contains("wired_harnesses"));
    CHECK_EQ(state["wired_harnesses"].size(), (size_t)3);
}

TEST(wire_refuses_when_no_models_are_installed) {
    TempHome home;
    const json res = fleet::wire_local_harnesses(wire_req(""), json::array(), "http://127.0.0.1:8098/v1");
    CHECK(!res.value("ok", true));
    CHECK(res.value("error", std::string("")).find("no models") != std::string::npos);
}

TEST(setup_report_hides_the_placeholder_model_and_explains_first_run) {
    TempHome home;
    const json settings_models = json::array({
        json{ { "id", "example-placeholder" }, { "model", "/tmp/REPLACE-ME.rad" },
               { "max_model_len", 32768 }, { "placement", "auto" }, { "kv_cache_dtype", "i8" } },
        json{ { "id", "qwen-real" }, { "model", "/models/qwen-real.rad" },
               { "max_model_len", 131072 }, { "placement", "all_vram" }, { "kv_cache_dtype", "i8" } },
    });
    const json report = fleet::build_setup_report(
        json::object(), json{ { "port", 8098 } }, settings_models,
        json{ { "enabled", false } }, "0");
    CHECK(report["installed_models"].is_array());
    CHECK_EQ(report["installed_models"].size(), (size_t)1);
    CHECK_EQ(report["installed_models"][0].value("id", std::string("")), std::string("qwen-real"));
    bool flagged = false;
    for (const json& n : report["notices"]) {
        if (n.value("code", std::string("")) == "placeholder_model") flagged = true;
    }
    CHECK(flagged);

    const json only_placeholder = fleet::build_setup_report(
        json::object(), json{ { "port", 8098 } },
        json::array({ json{ { "id", "example-placeholder" }, { "model", "/tmp/REPLACE-ME.rad" } } }),
        json{ { "enabled", false } }, "0");
    CHECK(only_placeholder["installed_models"].empty());
    CHECK(!only_placeholder["checklist"].value("models_ready", true));
    bool first_run = false;
    for (const json& n : only_placeholder["notices"]) {
        if (n.value("code", std::string("")) == "placeholder_model" &&
            n.value("level", std::string("")) == "warn") first_run = true;
    }
    CHECK(first_run);
}
