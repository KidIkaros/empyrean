/* tests/memory_test.cpp -- the rad-memory integration (--memory-url), driven in process.
 *
 * The serving side runs exactly as for a real request (Router::dispatch against the fakes); the
 * sidecar is a real httplib listener on an OS-assigned loopback port, because the augment and
 * archive posts are real sockets by design -- the engine carries no in-process seam for what the
 * kernel authenticates. What is asserted is the contract, not the network: the rewrite reaches
 * the template, the answer reaches the archive, an opted-out request is invisible, and a dead
 * sidecar never breaks serving.
 */
#include "server_fakes.h"
#include "cpp-httplib/httplib.h"

namespace {

/* A rad-memory sidecar in miniature: /memory/augment answers the rewrite the real one would
 * (the memory block prepended, the control key stripped, the routing facts in info), and
 * /memory/archive records what the engine reports back. */
struct FakeMemory {
    httplib::Server app;
    std::thread thread;
    int port = 0;
    std::mutex mu;
    std::vector<json> augments;
    std::vector<json> archives;
    /* When false the listener accepts and never answers, which is how a wedged sidecar looks. */
    bool answer = true;

    FakeMemory() {
        app.Post("/memory/augment", [this](const httplib::Request& q, httplib::Response& res) {
            json env = json::parse(q.body, nullptr, false);
            {
                std::lock_guard<std::mutex> lk(mu);
                augments.push_back(env);
            }
            if (!answer) return;
            json chat = env.value("body", json::object());
            bool enabled = true;
            const auto rm = chat.find("radiance_memory");
            if (rm != chat.end() && rm->is_object()) enabled = rm->value("enabled", true);
            json info = { { "enabled", enabled }, { "namespace", "default" },
                          { "conversation", "conv-test" } };
            if (enabled) {
                json mem = { { "role", "system" }, { "content", "memory-block-zebra" } };
                chat["messages"].insert(chat["messages"].begin(), mem);
            }
            chat.erase("radiance_memory");
            res.set_content(json({ { "body", chat }, { "info", info } }).dump(),
                            "application/json");
        });
        app.Post("/memory/archive", [this](const httplib::Request& q, httplib::Response& res) {
            json body = json::parse(q.body, nullptr, false);
            {
                std::lock_guard<std::mutex> lk(mu);
                archives.push_back(body);
            }
            res.set_content(R"({"archived":true})", "application/json");
        });
        /* httplib's Server never tells the port a bind to 0 got, so probe one with a raw socket
         * first: bind, read the assignment, close, rebind. The close-to-rebind race is theoretical
         * on loopback in a test process, and the retry covers it. */
        for (int attempt = 0; attempt < 8 && port <= 0; ++attempt) {
            const int probe = (int)::socket(AF_INET, SOCK_STREAM, 0);
            if (probe < 0) throw std::runtime_error("memory_test: no socket");
            sockaddr_in a{};
            a.sin_family = AF_INET;
            a.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
            a.sin_port = 0;
            if (::bind(probe, (sockaddr*)&a, sizeof a) < 0) {
                ::close(probe);
                throw std::runtime_error("memory_test: probe bind failed");
            }
            socklen_t alen = sizeof a;
            if (getsockname(probe, (sockaddr*)&a, &alen) == 0) port = ntohs(a.sin_port);
            ::close(probe);
            if (port > 0 && !app.bind_to_port("127.0.0.1", port)) port = 0;   /* lost the race; retry */
        }
        if (port <= 0) throw std::runtime_error("memory_test: no ephemeral port");
        thread = std::thread([this] { app.listen_after_bind(); });
    }
    ~FakeMemory() {
        app.stop();
        if (thread.joinable()) thread.join();
    }

    std::string url() const { return "http://127.0.0.1:" + std::to_string(port); }

    bool wait_archives(size_t n, int ms = 2000) {
        const auto end = std::chrono::steady_clock::now() + std::chrono::milliseconds(ms);
        while (std::chrono::steady_clock::now() < end) {
            {
                std::lock_guard<std::mutex> lk(mu);
                if (archives.size() >= n) return true;
            }
            std::this_thread::sleep_for(std::chrono::milliseconds(10));
        }
        return false;
    }
};

}  /* namespace */

TEST(memory_augmentation_reaches_the_template_and_the_answer_the_archive) {
    FakeMemory mem;
    Fixture f(Fixture::Tweak{ [&](ServerOptions& o, Deps&) { o.memory_url = mem.url(); } });
    f.sched.reply = "the zebra lives at 47831";

    const HttpResponse r = f.post("/v1/chat/completions",
                                  R"({"messages":[{"role":"user","content":"where is the zebra?"}]})");
    CHECK_EQ(r.status, 200);

    /* The augment call carried the original body and the rewrite reached the render. */
    REQUIRE_EQ((int)mem.augments.size(), 1);
    CHECK(mem.augments[0]["body"]["messages"][0]["content"].get<std::string>() == "where is the zebra?");
    CHECK(f.tmpl.last_prompt.find("memory-block-zebra") != std::string::npos);
    CHECK(f.tmpl.last_prompt.find("where is the zebra?") != std::string::npos);

    /* The completed answer was archived under the sidecar's routing facts. */
    CHECK(mem.wait_archives(1));
    std::lock_guard<std::mutex> lk(mem.mu);
    REQUIRE_EQ((int)mem.archives.size(), 1);
    CHECK_EQ(mem.archives[0]["assistant"].get<std::string>(), std::string("the zebra lives at 47831"));
    CHECK_EQ(mem.archives[0]["namespace"].get<std::string>(), std::string("default"));
    CHECK_EQ(mem.archives[0]["conversation"].get<std::string>(), std::string("conv-test"));
}

TEST(memory_opt_out_is_neither_injected_nor_archived) {
    FakeMemory mem;
    Fixture f(Fixture::Tweak{ [&](ServerOptions& o, Deps&) { o.memory_url = mem.url(); } });
    f.sched.reply = "a plain answer";

    const HttpResponse r = f.post("/v1/chat/completions",
        R"({"messages":[{"role":"user","content":"hi"}],"radiance_memory":{"enabled":false}})");
    CHECK_EQ(r.status, 200);

    /* The request still went through the sidecar -- it owns the opt-out semantics -- but nothing
     * was injected, and the reply parser saw no control key. */
    REQUIRE_EQ((int)mem.augments.size(), 1);
    CHECK(f.tmpl.last_prompt.find("memory-block-zebra") == std::string::npos);
    CHECK(!mem.wait_archives(1, 600));
}

TEST(memory_degradation_never_breaks_serving) {
    /* Nothing listens on the port: the request is served without memory, as if stateless. */
    Fixture f(Fixture::Tweak{ [&](ServerOptions& o, Deps&) {
        o.memory_url = "http://127.0.0.1:1";
        o.memory_timeout_ms = 300;
    } });
    f.sched.reply = "still here";
    const HttpResponse r = f.post("/v1/chat/completions",
                                  R"({"messages":[{"role":"user","content":"hi"}]})");
    CHECK_EQ(r.status, 200);
    CHECK_EQ(json::parse(r.body)["choices"][0]["message"]["content"].get<std::string>(),
             std::string("still here"));
}

TEST(memory_wedged_sidecar_times_out_and_serves) {
    FakeMemory mem;
    mem.answer = false;
    Fixture f(Fixture::Tweak{ [&](ServerOptions& o, Deps&) {
        o.memory_url = mem.url();
        o.memory_timeout_ms = 300;
    } });
    f.sched.reply = "answered anyway";
    const int64_t t0 = std::chrono::steady_clock::now().time_since_epoch().count();
    const HttpResponse r = f.post("/v1/chat/completions",
                                  R"({"messages":[{"role":"user","content":"hi"}]})");
    const double secs = (double)(std::chrono::steady_clock::now().time_since_epoch().count() - t0) / 1e9;
    CHECK_EQ(r.status, 200);
    /* The timeout bound the wait: not the transport's write_timeout, not forever. */
    CHECK(secs < 30.0);
}

TEST(memory_streaming_answer_is_archived_too) {
    FakeMemory mem;
    Fixture f(Fixture::Tweak{ [&](ServerOptions& o, Deps&) { o.memory_url = mem.url(); } });
    f.sched.reply = "streamed zebra";

    HttpResponse r = f.post("/v1/chat/completions",
                            R"({"messages":[{"role":"user","content":"hi"}],"stream":true})");
    CHECK_EQ(r.status, 200);
    const std::string wire = drain(r);
    CHECK(wire.find("streamed zebra") != std::string::npos);

    CHECK(mem.wait_archives(1));
    std::lock_guard<std::mutex> lk(mem.mu);
    REQUIRE_EQ((int)mem.archives.size(), 1);
    CHECK_EQ(mem.archives[0]["assistant"].get<std::string>(), std::string("streamed zebra"));
}

TEST(memory_is_absent_without_a_url_and_costs_nothing) {
    Fixture f;
    f.sched.reply = "plain";
    const HttpResponse r = f.post("/v1/chat/completions",
                                  R"({"messages":[{"role":"user","content":"hi"}]})");
    CHECK_EQ(r.status, 200);
    /* No injection: the render is exactly the conversation as sent. */
    CHECK(f.tmpl.last_prompt.find("memory") == std::string::npos);
}

/* 2026-12-17: the fleet's /admin/memory probe POSTed /memory/status and the real sidecar
 * (GET-only) never answered — reachable stayed false forever, and no test knew because the
 * probe lives at fleet level, not in the serving path. Pin the primitive contract: a status
 * endpoint speaks GET, and a POST to it is wrong. */
TEST(memory_status_probe_is_a_get) {
    httplib::Server app;
    app.Get("/memory/status", [](const httplib::Request&, httplib::Response& res) {
        res.set_content(R"({"entries":0,"namespaces":[]})", "application/json");
    });
    /* probe a free port, then rebind — httplib cannot bind 0-and-tell */
    int port = 0;
    {
        int s = socket(AF_INET, SOCK_STREAM, 0);
        sockaddr_in a{};
        a.sin_family = AF_INET;
        a.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
        a.sin_port = 0;
        if (bind(s, (sockaddr*)&a, sizeof a) == 0) {
            socklen_t al = sizeof a;
            if (getsockname(s, (sockaddr*)&a, &al) == 0) port = ntohs(a.sin_port);
        }
        close(s);
    }
    REQUIRE(port > 0);
    std::thread t([&] { app.listen("127.0.0.1", port); });
    for (int i = 0; i < 100 && !app.is_running(); ++i) std::this_thread::sleep_for(std::chrono::milliseconds(10));

    std::string out;
    int status = 0;
    CHECK(server::loopback_get("127.0.0.1", port, "/memory/status", 800, &status, &out));
    CHECK(status == 200);
    CHECK(out.find("entries") != std::string::npos);
    /* a POST to the same path is refused by httplib's method-strict routing — the exact
     * mismatch that hid the fleet probe failure */
    out.clear();
    status = 0;
    CHECK(!server::loopback_post_json("127.0.0.1", port, "/memory/status", "", 800, &status, &out));

    app.stop();
    t.join();
}
