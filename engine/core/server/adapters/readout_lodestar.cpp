/* readout_lodestar.cpp -- StartLux-Decision: its prompt and answer (readout_template.h).
 *
 * A C++ rewrite of startlux_decide/prompt.py (state_text, value_text, option_lines, messages at
 * thinking off) and readout.py (probabilities, choice/score confidence, the answer shapes), its
 * strings kept as they are: the model was trained on exactly that text.
 *
 * Differences in kind from the code-readout family (meteor/glide/...):
 *
 * - The options are LETTERS: a question never has more than 26, and wide-choice knockout
 *   tournaments (the package's multi-pass grouping for longer lists) are NOT served — a longer
 *   choice list is a 400, not a silent second pass the caller did not ask for.
 * - Temperatures are per question TYPE (noul 1.3289, choice 1.2937, score 1.2902 in the release's
 *   decision_config.json) where the engine's shared readout applies one container temperature.
 *   The container therefore carries temperature 1.0 and this adapter re-tempers the distribution
 *   in the answer, exactly the package's retemper(): p ** (1.0 / t_type), renormalised.
 */
#include "readout_template.h"
#include "systemone.h"

#include "util/json.h"

#include <algorithm>
#include <cmath>
#include <cstring>

namespace rad {
namespace server {

namespace {

const char* const kLodestarSystem =
    "Apply the criterion to the evidence. Choose exactly one listed option. Answer with its letter only.";
/* config.json's max_position_embeddings is 262144 for the release family; the 2B Instant card
 * measures prompts to 8192 and decision_config.json states no max_length of its own. */
constexpr int64_t kLodestarMaxLen = 262144;
constexpr int kLodestarMaxOptions = 26;   /* one letter per option, A to Z */
constexpr int kLodestarMaxLevels = 10;

/* Per-type temperatures of lodestar-letter-readout-v1, decision_config.json's temperature_by_type.
 * The container's shared readout temperature is 1.0, so the answer re-tempers to these exactly. */
constexpr double kTempNoul = 1.3289;
constexpr double kTempChoice = 1.2937;
constexpr double kTempScore = 1.2902;

/* state_text: a string as it is; any other JSON value as compact JSON with array indices
 * (annotate_indices: arrays of at least 8 elements carry "_index" on every element). */
json lodestar_annotate(const json& v) {
    if (v.is_array()) {
        json out = json::array();
        if (v.size() >= 8) {
            for (size_t i = 0; i < v.size(); ++i) {
                json inner = lodestar_annotate(v[i]);
                if (inner.is_object()) {
                    json row = inner;
                    row["_index"] = i;
                    out.push_back(std::move(row));
                } else {
                    json row = json::object();
                    row["_index"] = i;
                    row["value"] = std::move(inner);
                    out.push_back(std::move(row));
                }
            }
        } else {
            for (const json& e : v) out.push_back(lodestar_annotate(e));
        }
        return out;
    }
    if (v.is_object()) {
        json out = json::object();
        for (const auto& kv : v.items()) out[kv.key()] = lodestar_annotate(kv.value());
        return out;
    }
    return v;
}

std::string lodestar_state_text(const json& state) {
    if (state.is_string()) return state.get<std::string>();
    if (state.is_null() || (state.is_object() && state.empty()) || (state.is_array() && state.empty()))
        return "";
    return py_json_dumps(lodestar_annotate(state));
}

/* value_text: an option description or instruction as text (empty when empty). */
std::string lodestar_value_text(const json& v) {
    if (v.is_null()) return "";
    std::string s = v.is_string() ? v.get<std::string>() : py_json_dumps(v);
    const size_t a = s.find_first_not_of(" \t\n\r"), z = s.find_last_not_of(" \t\n\r");
    return a == std::string::npos ? "" : s.substr(a, z - a + 1);
}

/* _norm: whitespace/underscore/dash runs to one space, trimmed, lowered. */
std::string lodestar_norm(const std::string& s) {
    std::string out;
    bool ws = false;
    for (char c : s) {
        if (c == ' ' || c == '\t' || c == '\n' || c == '\r' || c == '_' || c == '-') {
            ws = true;
            continue;
        }
        if (ws && !out.empty()) out += ' ';
        out += (char)std::tolower((unsigned char)c);
        ws = false;
    }
    while (!out.empty() && out.back() == ' ') out.pop_back();
    return out;
}

/* _BARE: a bare letter or number option id: "A", "(a)", "2.", "option 3", "opt_3" — case-insensitive. */
bool lodestar_bare(const std::string& s) {
    std::string t = s;
    for (char& c : t) c = (char)std::tolower((unsigned char)c);
    size_t a = t.find_first_not_of(' '), z = t.find_last_not_of(' ');
    if (a == std::string::npos) return false;
    t = t.substr(a, z - a + 1);
    if (t.size() >= 2 && t.front() == '(' && (t.back() == ')' || t.size() >= 2)) {
        std::string inner = t.substr(1, t.size() - 1);
        if (!inner.empty() && (inner.back() == ')' || inner.back() == '.')) inner.pop_back();
        if (inner.size() == 1 && std::isalpha((unsigned char)inner[0])) return true;
    }
    if (t.size() == 1 && std::isalpha((unsigned char)t[0])) return true;
    if (t.size() == 2 && std::isalpha((unsigned char)t[0]) && (t[1] == ')' || t[1] == '.')) return true;
    std::string d = t;
    if (!d.empty() && (d.back() == ')' || d.back() == '.')) d.pop_back();
    if (!d.empty() && std::all_of(d.begin(), d.end(), [](char c) { return std::isdigit((unsigned char)c); }))
        return d.size() <= 3;
    for (const char* pre : { "option", "opt" }) {
        const size_t pl = std::strlen(pre);
        if (d.rfind(pre, 0) == 0) {
            std::string rest = d.substr(pl);
            if (!rest.empty() && (rest[0] == '_' || rest[0] == ' ')) rest = rest.substr(1);
            if (!rest.empty() && rest.size() <= 3 &&
                std::all_of(rest.begin(), rest.end(), [](char c) { return std::isdigit((unsigned char)c); }))
                return true;
        }
    }
    return false;
}

/* parse: each type's options as the prompt shows them, in letter order — prompt.py's validate_row
 * and from_systemone. Choice lists are capped at the letters there are, never grouped. */
int lodestar_options(const std::string& path, const std::string& type, const json& q, ReadoutOptions* o,
                     ApiError* err) {
    const json crit = q.contains("criteria") ? q["criteria"] : json();
    auto bad = [&](const std::string& why) {
        *err = err_bad(path + ".criteria", why);
        return RAD_E_INVAL;
    };
    /* validate_row: instructions are required for choice and score questions — empty ones are a
     * 400 here, never a fallback the model was not trained on. */
    if (type != "noul") {
        const json ins = q.contains("instructions") ? q["instructions"]
                         : q.contains("question")     ? q["question"]
                                                      : json();
        if (lodestar_value_text(ins).empty()) {
            *err = err_bad(path + ".instructions", "instructions are required for choice and score questions");
            return RAD_E_INVAL;
        }
    }
    if (type == "choice") {
        if (!crit.is_object()) return bad("a choice question needs criteria: {option: description or null}");
        if (crit.size() < 2) return bad("a question needs at least 2 options in one pass");
        if (crit.size() > (size_t)kLodestarMaxOptions)
            return bad("a choice question lists more than 26 options; lodestar letters run A to Z "
                       "and wide-choice knockout rounds are not served");
        for (const auto& kv : crit.items()) {
            if (kv.key().empty() || kv.key().size() > 200 ||
                kv.key().find_first_of("\n\r") != std::string::npos)
                return bad("bad option id: ids must be non-empty single-line strings of at most 200 characters");
            o->keys.push_back(kv.key());
            o->descs.push_back(lodestar_value_text(kv.value()));
        }
        return RAD_OK;
    }
    if (type == "noul") {
        /* Options are the fixed pair: true first, false second (prompt.py's from_systemone). */
        const json c = crit.is_object() ? crit : json::object();
        o->keys = { "true", "false" };
        o->descs.push_back(c.contains("true") ? lodestar_value_text(c["true"]) : "");
        o->descs.push_back(c.contains("false") ? lodestar_value_text(c["false"]) : "");
        return RAD_OK;
    }
    /* score: an ordered list of 2 to 10 levels, ids "0".."n-1", lowest first. The answer's legend
     * shows the levels as they were given (readout.py passes the raw values through). */
    if (!crit.is_array() || crit.size() < 2 || crit.size() > (size_t)kLodestarMaxLevels)
        return bad("a score question needs criteria: a list of 2 to 10 levels, lowest first");
    for (size_t i = 0; i < crit.size(); ++i) {
        o->keys.push_back(std::to_string(i));
        o->descs.push_back(lodestar_value_text(crit[i]));
        o->legend.push_back(crit[i]);
    }
    return RAD_OK;
}

/* prompt.py's messages: the system line, then Evidence / Question / Options in one user turn,
 * rendered in the release's chat template with thinking off (the empty think block ends it). */
std::vector<std::string> lodestar_chunks(const json& state, const json& q, const ReadoutOptions& o,
                                         const std::vector<std::string>& codes, size_t) {
    const std::string st = lodestar_state_text(state);
    const json ins = q.contains("instructions") ? q["instructions"]
                     : q.contains("question")     ? q["question"]
                                                  : json();
    const std::string qtype = q.value("type", std::string("choice"));
    const bool is_noul = qtype == "noul" || qtype == "bool";
    std::string instr = lodestar_value_text(ins);
    if (instr.empty() && is_noul) instr = "Which answer fits the evidence?";

    /* option_lines: the hide rule first — a choice whose ids are ALL bare letters/numbers and ALL
     * carry a description shows the descriptions alone, since "A) C: Paris" would make the letter
     * ambiguous; then per line: bare/criterionless options by their (noul-renamed) id, else
     * "id: criterion". */
    const bool is_choice = !is_noul && qtype != "score";
    bool hide = is_choice && !o.keys.empty();
    for (size_t i = 0; i < o.keys.size() && hide; ++i)
        hide = lodestar_bare(o.keys[i]) && !o.descs[i].empty();

    /* messages(): a state of whitespace alone is shown as "(none)". */
    std::string u = "Evidence:\n" + (blank_text(st) ? std::string("(none)") : st) +
                    "\n\nQuestion: " + instr + "\nOptions:\n";
    for (size_t i = 0; i < o.keys.size(); ++i) {
        std::string name = o.keys[i];
        if (is_noul) name = o.keys[i] == "true" ? "yes" : "no";
        std::string body;
        if (hide) {
            body = o.descs[i];
        } else if (o.descs[i].empty() || lodestar_norm(o.descs[i]) == lodestar_norm(name)) {
            body = name;
        } else {
            body = name + ": " + o.descs[i];
        }
        u += (i ? "\n" : "") + codes[i] + ") " + body;
    }
    return { std::string("<|im_start|>system\n") + kLodestarSystem + "<|im_end|>\n<|im_start|>user\n" + u +
             "<|im_end|>\n<|im_start|>assistant\n<think>\n\n</think>\n\n" };
}

/* readout.py's retemper: probabilities read at temperature 1 re-read at the type's temperature —
 * p ** (1 / t), renormalised. */
std::vector<double> lodestar_retemper(const std::vector<double>& p, double t) {
    std::vector<double> out(p.size());
    double s = 0.0;
    for (size_t i = 0; i < p.size(); ++i) {
        out[i] = std::pow(std::max(p[i], 1e-300), 1.0 / t);
        s += out[i];
    }
    if (s > 0) for (double& v : out) v /= s;
    return out;
}

/* choice_confidence: (n * p_max - 1) / (n - 1), clamped to [0, 1]. */
double lodestar_choice_confidence(const std::vector<double>& p) {
    const size_t n = p.size();
    if (n < 2) return 1.0;
    double mx = 0.0;
    for (double v : p) mx = std::max(mx, v);
    return std::min(1.0, std::max(0.0, ((double)n * mx - 1.0) / ((double)n - 1.0)));
}

/* score_confidence: 1 minus the probability-weighted distance in levels from the most likely one,
 * relative to the same distance for an even spread measured from the middle level, floored at 0. */
double lodestar_score_confidence(const std::vector<double>& p) {
    const size_t n = p.size();
    size_t m = 0;
    for (size_t i = 1; i < n; ++i) if (p[i] > p[m]) m = i;
    double spread = 0.0;
    for (size_t i = 0; i < n; ++i) spread += p[i] * std::abs((double)i - (double)m);
    double even = 0.0;
    for (size_t i = 0; i < n; ++i) even += std::abs((double)i - ((double)n - 1.0) / 2.0);
    even /= (double)n;
    return even ? std::max(0.0, 1.0 - spread / even) : 1.0;
}

/* readout.py's answer: re-tempered per type, then the /v1/systemone shapes. */
json lodestar_answer(const ReadoutQuestion& q, const std::vector<double>& p0) {
    const double t = q.type == "noul" ? kTempNoul : q.type == "score" ? kTempScore : kTempChoice;
    const std::vector<double> p = lodestar_retemper(p0, t);
    json a = json::object();
    a["type"] = q.type;
    if (q.type == "noul") {
        /* options order is true first, false second: the answer is P(true). */
        a["noul"] = p[0];
        return a;
    }
    json probs = json::object();
    for (size_t i = 0; i < p.size(); ++i) probs[q.keys[i]] = p[i];
    if (q.type == "choice") {
        size_t best = 0;
        for (size_t i = 1; i < p.size(); ++i) if (p[i] > p[best]) best = i;
        a["choice"] = q.keys[best];
        a["confidence"] = lodestar_choice_confidence(p);
        a["probabilities"] = std::move(probs);
        return a;
    }
    double expected = 0.0;
    for (size_t i = 0; i < p.size(); ++i) expected += (double)i * p[i];
    a["score"] = expected;
    a["confidence"] = lodestar_score_confidence(p);
    a["probabilities"] = std::move(probs);
    json legend = json::object();
    for (size_t i = 0; i < q.keys.size(); ++i) legend[q.keys[i]] = q.legend[i];
    a["legend"] = std::move(legend);
    return a;
}

}  /* namespace */

extern const ReadoutTemplate kReadoutLodestar = {
    "lodestar", lodestar_options, lodestar_chunks, ReadoutTemplate::kNoImages, 0, kLodestarMaxLen,
    lodestar_answer };
static const bool kLodestarAdded = readout_template_add(&kReadoutLodestar);

}  /* namespace server */
}  /* namespace rad */
