/* readout_lodestar_test.cpp -- the lodestar template (core/server/adapters/readout_lodestar.cpp)
 * against StartLux-Decision's own prompt.py and readout.py.
 *
 * The expected prompts are what startlux_decide/prompt.py's messages() writes for the same
 * request, its chat template rendered as the release's tokenizer renders it at enable_thinking
 * off (verified against chat_template.jinja). The answers are readout.py's shapes: the per-type
 * retemper from the container's temperature 1.0, then noul/choice/score with its confidences.
 */
#include "readout_fixture.h"

namespace rad {
namespace server {
extern const ReadoutTemplate kReadoutLodestar;
}
}

namespace {

/* The fixture's request, valid for lodestar: score and choice need nonempty instructions. */
const char* const kLodestarRequest = R"({
  "state": {"customer": "Ana", "note": "Parcel late, box crushed.\n"},
  "questions": {
    "refund": {"type": "noul", "instructions": "Does the customer ask for money back?",
               "criteria": {"true": "Asks for a refund"}},
    "team": {"type": "choice", "instructions": "Route the task",
             "criteria": {"shipping": "Delivery problems", "billing": null, "x_y": "", "n": 3}},
    "tone": {"type": "score", "instructions": "How angry is the customer?",
             "criteria": ["Calm", "Annoyed", "Angry"]},
    "city": {"type": "choice", "instructions": "Pick a city",
             "criteria": {"A": "Paris", "B": "London", "C": "Berlin"}}
  }
})";

const char* const kLodestarHead =
    "<|im_start|>system\nApply the criterion to the evidence. Choose exactly one listed option. "
    "Answer with its letter only.<|im_end|>\n<|im_start|>user\nEvidence:\n{\"customer\": \"Ana\", "
    "\"note\": \"Parcel late, box crushed.\\n\"}\n\nQuestion: ";
const char* const kLodestarTail = "<|im_end|>\n<|im_start|>assistant\n<think>\n\n</think>\n\n";

}  /* namespace */

TEST(lodestar_is_registered) {
    CHECK_EQ(std::string(kReadoutLodestar.name), std::string("lodestar"));
}

/* prompt.py's messages() for the four questions, lettered as the release letters them. */
TEST(lodestar_prompts_are_the_releases) {
    ReadoutRequest r;
    ApiError e;
    REQUIRE_EQ(parse(kLodestarRequest, settings("lodestar"), &r, &e), RAD_OK);
    REQUIRE_EQ(r.questions.size(), (size_t)4);
    CHECK_EQ(text(*find(r, "refund")),
             std::string(kLodestarHead) + "Does the customer ask for money back?\nOptions:\n"
             "A) yes: Asks for a refund\nB) no" + kLodestarTail);
    CHECK_EQ(text(*find(r, "team")),
             std::string(kLodestarHead) + "Route the task\nOptions:\n"
             "A) shipping: Delivery problems\nB) billing\nC) x_y\nD) n: 3" + kLodestarTail);
    CHECK_EQ(text(*find(r, "tone")),
             std::string(kLodestarHead) + "How angry is the customer?\nOptions:\n"
             "A) 0: Calm\nB) 1: Annoyed\nC) 2: Angry" + kLodestarTail);
    /* the hide rule: every id a bare letter, every option described — the letters alone would be
     * ambiguous, so the descriptions stand alone. */
    CHECK_EQ(text(*find(r, "city")),
             std::string(kLodestarHead) + "Pick a city\nOptions:\n"
             "A) Paris\nB) London\nC) Berlin" + kLodestarTail);
    CHECK(find(r, "refund")->keys == std::vector<std::string>({ "true", "false" }));
    CHECK(find(r, "tone")->keys == std::vector<std::string>({ "0", "1", "2" }));
}

/* readout.py: softmax at temperature 1 in the shared readout, re-tempered per type in the answer
 * — p ** (1 / t_type), renormalised — then its shapes and confidences. */
TEST(lodestar_answers_are_the_releases) {
    ReadoutRequest r;
    ApiError e;
    const ReadoutSettings s = settings("lodestar", 1.0);
    REQUIRE_EQ(parse(kLodestarRequest, s, &r, &e), RAD_OK);
    std::vector<float> row(255, 99.0f);   /* past the options: never read */
    row[0] = 1.0f; row[1] = 0.5f; row[2] = 0.0f; row[3] = -1.0f;

    /* noul, temperature 1.3289: P(true) = softmax(z/1) [true] retempered — for two options,
     * p ^ (1/t) renormalised. */
    json a;
    REQUIRE_EQ(readout_answer(*find(r, "refund"), row, s, &a, &e), RAD_OK);
    const double z1 = std::exp(1.0), z2 = std::exp(0.5);
    const double pt = z1 / (z1 + z2);                    /* at temperature 1 */
    const double rt = std::pow(pt, 1.0 / 1.3289);
    const double rf = std::pow(1.0 - pt, 1.0 / 1.3289);
    CHECK(std::fabs(a["noul"].get<double>() - rt / (rt + rf)) < 1e-9);
    CHECK(a["type"] == "noul");

    /* choice, temperature 1.2937, over four letters: confidence (n * p_max - 1) / (n - 1). */
    REQUIRE_EQ(readout_answer(*find(r, "team"), row, s, &a, &e), RAD_OK);
    CHECK(a["type"] == "choice");
    CHECK(a["choice"] == "shipping");
    double base[4] = { std::exp(1.0), std::exp(0.5), 1.0, std::exp(-1.0) };
    double bs = base[0] + base[1] + base[2] + base[3];
    double pw[4], ps = 0.0;
    for (int i = 0; i < 4; ++i) { pw[i] = std::pow(base[i] / bs, 1.0 / 1.2937); ps += pw[i]; }
    const double pmax = pw[0] / ps;
    CHECK(std::fabs(a["probabilities"]["shipping"].get<double>() - pmax) < 1e-9);
    CHECK(std::fabs(a["confidence"].get<double>() - (4.0 * pmax - 1.0) / 3.0) < 1e-9);

    /* score, temperature 1.2902: the expected level, its legend, distance confidence. */
    REQUIRE_EQ(readout_answer(*find(r, "tone"), row, s, &a, &e), RAD_OK);
    CHECK(a["type"] == "score");
    double lb[3] = { std::exp(1.0), std::exp(0.5), 1.0 };
    double ls = lb[0] + lb[1] + lb[2];
    double lw[3], lss = 0.0;
    for (int i = 0; i < 3; ++i) { lw[i] = std::pow(lb[i] / ls, 1.0 / 1.2902); lss += lw[i]; }
    double expected = 0.0;
    for (int i = 0; i < 3; ++i) expected += (double)i * (lw[i] / lss);
    CHECK(std::fabs(a["score"].get<double>() - expected) < 1e-9);
    CHECK(a["legend"]["0"] == "Calm");
    CHECK(a["legend"]["2"] == "Angry");
}

/* What lodestar refuses by name: a choice past the letters (no knockout rounds served), empty
 * instructions on choice and score, a one-option choice. */
TEST(lodestar_refuses_what_the_release_refuses) {
    ReadoutRequest r;
    ApiError e;
    std::string wide = R"({"state": "s", "questions": {"w": {"type": "choice", )"
                       R"("instructions": "pick", "criteria": {)";
    for (int i = 0; i < 27; ++i)
        wide += (i ? ", " : "") + std::string("\"opt") + std::to_string(i) + "\": null";
    wide += "}}}}";
    CHECK(parse(wide, settings("lodestar"), &r, &e) != RAD_OK);

    const char* const bare_choice = R"({"state": "s", "questions": {"c": {"type": "choice",
        "instructions": "", "criteria": {"a": null, "b": null}}}})";
    CHECK(parse(bare_choice, settings("lodestar"), &r, &e) != RAD_OK);

    const char* const one = R"({"state": "s", "questions": {"c": {"type": "choice",
        "instructions": "pick", "criteria": {"a": null}}}})";
    CHECK(parse(one, settings("lodestar"), &r, &e) != RAD_OK);
}
