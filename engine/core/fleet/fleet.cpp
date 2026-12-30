/* fleet/fleet.cpp -- the models of one configuration, served by one process (fleet/fleet.h). */
#include "fleet/fleet.h"
#include "fleet/broker.h"
#include "fleet/caps_cache.h"
#include "fleet/policy.h"
#include "fleet/setup.h"
#include "fleet/telemetry.h"
#include "engine.h"
#include "engine_hostmem.h"
#include "gpu_family.h"
#include "hf_model.h"
#include "rad_internal.h"
#include "server/front.h"
#include "server/history.h"
#include "server/metrics.h"
#include "util/stallwatch.h"

#include "rad_device.h"
#include "device/device.h"

#include "util/json.h"

#include <arpa/inet.h>

#include <algorithm>
#include <atomic>
#include <cerrno>
#include <cstdlib>
#include <chrono>
#include <set>
#include <condition_variable>
#include <csignal>
#include <cstring>
#include <deque>
#include <filesystem>
#include <fstream>
#include <functional>
#include <future>
#include <map>
#include <memory>
#include <pthread.h>
#include <mutex>
#include <optional>
#include <sstream>
#include <thread>

#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <sys/statvfs.h>
#include <sys/wait.h>
#include <unistd.h>
#ifdef __GLIBC__
#include <malloc.h>
#endif

namespace rad::fleet {

namespace {

/* Empyrean Studio onboard/convert/tune job state (singleton per fleet process).
 * Never uses a shell: all invocations are fork/execvp with strict target validation. */
struct OnboardJobState {
    std::mutex mu;
    bool has_job = false;
    bool active = false;
    pid_t pid = -1;
    std::string id;
    std::string mode;
    std::string target;
    std::string status;  /* running | done | failed | cancelled */
    std::string stage;
    int64_t started_unix = 0;
    int64_t finished_unix = 0;
    int exit_code = -1;
    std::deque<std::string> lines;
    std::thread reader;
    uint64_t seq = 0;

    void push_line_locked(const std::string& line) {
        if (line.empty()) return;
        std::string clean = line;
        if (clean.size() > 400) clean.resize(400);
        lines.push_back(clean);
        while (lines.size() > 400) lines.pop_front();
        if (clean.find("[acquire]") != std::string::npos) stage = "acquire";
        else if (clean.find("[convert]") != std::string::npos) stage = "convert";
        else if (clean.find("[register") != std::string::npos) stage = "register";
        else if (clean.find("[rad-tune]") != std::string::npos) stage = "rad-tune";
        else if (clean.find("[preflight]") != std::string::npos) stage = "preflight";
        else if (clean.find("[ceiling]") != std::string::npos) stage = "ceiling";
        else if (clean.find("[measuring baseline]") != std::string::npos) stage = "baseline";
        else if (clean.find("[lever:") != std::string::npos) stage = "hillclimb";
        else if (clean.find("[quality gates]") != std::string::npos) stage = "gates";
        else if (clean.find("[tune]") != std::string::npos) stage = "tune";
        else if (clean.find("[audit]") != std::string::npos) stage = "audit";
        else if (clean.find("[garak]") != std::string::npos) stage = "garak";
        else if (clean.find("RESULT —") != std::string::npos) stage = "report";
    }

    Json snapshot() {
        std::lock_guard<std::mutex> lk(mu);
        if (!has_job) return Json{ { "active", false }, { "job", nullptr } };
        Json arr = Json::array();
        for (const std::string& l : lines) arr.push_back(l);
        return Json{
            { "active", active },
            { "job", {
                { "id", id },
                { "mode", mode },
                { "target", target },
                { "status", status },
                { "stage", stage },
                { "started_unix", started_unix },
                { "finished_unix", finished_unix },
                { "exit_code", exit_code },
                { "lines", arr },
            } },
        };
    }

    void cancel_and_join() {
        pid_t p = -1;
        {
            std::lock_guard<std::mutex> lk(mu);
            if (active && pid > 0) {
                p = pid;
                status = "cancelled";
            }
        }
        if (p > 0) {
            ::kill(-p, SIGTERM);
            for (int i = 0; i < 20; ++i) {
                int st = 0;
                if (::waitpid(p, &st, WNOHANG) != 0) break;
                std::this_thread::sleep_for(std::chrono::milliseconds(100));
            }
            ::kill(-p, SIGKILL);
        }
        if (reader.joinable()) reader.join();
    }
};

OnboardJobState& onboard_state() {
    static OnboardJobState s;
    return s;
}

std::string empyrean_scripts_dir() {
    char buf[4096] = {};
    const ssize_t n = ::readlink("/proc/self/exe", buf, sizeof(buf) - 1);
    if (n > 0) {
        buf[n] = '\0';
        std::filesystem::path exe(buf);
        const std::filesystem::path p = exe.parent_path().parent_path().parent_path() / "scripts";
        if (std::filesystem::is_directory(p)) return p.string();
    }
    return "";
}

bool safe_onboard_target(const std::string& t) {
    if (t.empty() || t.size() > 256) return false;
    if (t.front() == '-') return false;
    if (t.find("..") != std::string::npos) return false;
    for (unsigned char c : t) {
        const bool ok = std::isalnum(c) || c == '.' || c == '_' || c == '/' ||
                        c == '@' || c == ':' || c == '~' || c == '-' || c == '+';
        if (!ok) return false;
    }
    return true;
}

std::string expand_tilde_path(const std::string& p) {
    if (p.size() >= 2 && p[0] == '~' && p[1] == '/') {
        if (const char* home = std::getenv("HOME")) return std::string(home) + p.substr(1);
    }
    return p;
}

bool run_exec_capture(const std::vector<std::string>& argv, int timeout_ms, std::string* out, int* exit_code) {
    int fds[2];
    if (::pipe(fds) != 0) return false;
    const pid_t pid = ::fork();
    if (pid < 0) {
        ::close(fds[0]);
        ::close(fds[1]);
        return false;
    }
    if (pid == 0) {
        ::setpgid(0, 0);
        ::dup2(fds[1], STDOUT_FILENO);
        ::dup2(fds[1], STDERR_FILENO);
        ::close(fds[0]);
        ::close(fds[1]);
        std::vector<char*> cargs;
        cargs.reserve(argv.size() + 1);
        for (const std::string& a : argv) cargs.push_back(const_cast<char*>(a.c_str()));
        cargs.push_back(nullptr);
        ::execvp(cargs[0], cargs.data());
        ::_exit(127);
    }
    ::close(fds[1]);
    int flags = ::fcntl(fds[0], F_GETFL, 0);
    if (flags >= 0) ::fcntl(fds[0], F_SETFL, flags | O_NONBLOCK);
    const auto deadline = std::chrono::steady_clock::now() + std::chrono::milliseconds(timeout_ms);
    char buf[4096];
    out->clear();
    bool exited = false;
    int status = 0;
    while (true) {
        struct pollfd pfd { fds[0], POLLIN, 0 };
        const int rem_ms = (int)std::chrono::duration_cast<std::chrono::milliseconds>(
            deadline - std::chrono::steady_clock::now()).count();
        if (rem_ms <= 0) {
            ::kill(-pid, SIGKILL);
            break;
        }
        const int pr = ::poll(&pfd, 1, std::min(rem_ms, 200));
        if (pr > 0) {
            ssize_t r;
            while ((r = ::read(fds[0], buf, sizeof(buf))) > 0) {
                if (out->size() < 262144) out->append(buf, (size_t)r);
            }
            if (r == 0) {
                // EOF
                if (::waitpid(pid, &status, 0) == pid) exited = true;
                break;
            }
        }
        const pid_t wr = ::waitpid(pid, &status, WNOHANG);
        if (wr == pid) {
            ssize_t r;
            while ((r = ::read(fds[0], buf, sizeof(buf))) > 0) {
                if (out->size() < 262144) out->append(buf, (size_t)r);
            }
            exited = true;
            break;
        }
    }
    ::close(fds[0]);
    if (!exited) {
        ::waitpid(pid, &status, 0);
        *exit_code = -1;
        return false;
    }
    *exit_code = WIFEXITED(status) ? WEXITSTATUS(status) : -1;
    return true;
}

/* Returns idle pinned staging pools (sweep rings/windows and paging scratch) and unused glibc
 * arena pages to the OS so an idle fleet or tight host-pin check does not lose GiBs to
 * process-lifetime caches (#718). */
void trim_host_caches(bool drop_pinned_pools) {
    if (drop_pinned_pools) {
        sweep_buffers_trim();
        (void)dev_page_trim_scratch();
    }
#ifdef __GLIBC__
    (void)::malloc_trim(0);
#endif
}

using json = rad::Json;
/* kMiB is shared in core/rad_internal.h. */

/* SIGINT and SIGTERM are handled so every `~Engine` runs: --profile-ops prints its table, the
 * placement summary prints, and in-flight requests drain instead of being cut. SIGHUP re-reads the
 * file. The handler only stores to lock-free atomics and the scheduler thread does the work,
 * because stopping takes locks and joins threads, which is not async-signal-safe. A second SIGINT
 * or SIGTERM gets the default disposition, so the operator can still force an immediate kill. */
std::atomic<bool> g_stop{false};
std::atomic<bool> g_hup{false};
void on_stop(int) { g_stop.store(true, std::memory_order_relaxed); }
void on_hup(int) { g_hup.store(true, std::memory_order_relaxed); }

/* The listener's settings. Every model carries the same server keys (the loader writes them into
 * each model's options), so the first model's are the process's. Worker threads cover every
 * model's admission ceiling, as one server's cover its own, plus the requests that wait for a
 * model to load. */
server::TransportOptions transport_options(const FleetConfig& fc,
                                           const std::shared_ptr<server::Keyring>& keyring) {
    const Config& c = fc.models.front().cfg;
    server::TransportOptions t;
    t.host = c.host;
    t.port = c.port;
    t.n_threads = server::idle_workers(c.http_threads);
    t.api_key = c.api_key;
    t.cors = c.cors;
    t.keyless_remote_access = c.keyless_remote_access;
    t.loopback_keyless = c.loopback_keyless;
    t.keyless_subnets = c.keyless_subnets;
    t.local_hosts = c.allow_hosts;
    t.read_timeout_s = c.http_read_timeout_s;
    t.write_timeout_s = c.http_write_timeout_s;
    t.keep_alive_timeout_s = c.http_keep_alive_timeout_s;
    t.max_body_bytes = (size_t)c.http_max_body_mib << 20;
    t.trusted_proxies = c.trusted_proxies;
    t.keyring = keyring;
    /* ADR-0076: the mesh ingress and its provenance channel. The provenance file sits beside
     * the keyring — one state dir per box, one well-known place the bridge writes. */
    t.mesh_port = c.mesh_port;
    if (t.mesh_port > 0) {
        const std::string kpath = fc.keyring_path.empty()
                                      ? server::keyring_default_dir() + "/keyring.json"
                                      : fc.keyring_path;
        t.provenance_file = kpath.substr(0, kpath.find_last_of('/')) + "/mesh-provenance";
    }
    const int64_t spare = 64;
    int64_t depth = 0;
    for (const ModelEntry& m : fc.models)
        depth += m.cfg.max_queued_requests > 0 ? m.cfg.max_queued_requests : m.cfg.max_seqs * 8;
    t.max_threads = depth + spare;
    t.max_queued = spare;
    return t;
}

/* The bytes a model's weights take on disk: its container, or the files of a checkpoint
 * directory. The card choice's first guess at a model never loaded before. */
int64_t source_bytes(const std::string& path) {
    namespace fs = std::filesystem;
    std::error_code ec;
    if (fs::is_regular_file(path, ec)) return (int64_t)fs::file_size(path, ec);
    int64_t n = 0;
    if (fs::is_directory(path, ec))
        for (const auto& f : fs::recursive_directory_iterator(path, ec))
            if (f.is_regular_file(ec)) n += (int64_t)f.file_size(ec);
    return n;
}

/* The bytes a model is first planned to take on each card: its last claim, the claim its
 * configuration fixes, or for a model never loaded before its share of what it reads from disk
 * and a GiB. */
int64_t first_guess(int64_t last_claim, const Config& cfg) {
    int64_t guess = last_claim;
    if (cfg.given.count("--gpu-memory-mib")) guess = cfg.gpu_memory_mib * kMiB;
    if (guess <= 0) guess = source_bytes(cfg.model) / std::max(cfg.tp, 1) + 1024 * kMiB;
    return guess;
}

std::string cards_str(const std::vector<int>& v) {
    std::string s;
    for (int c : v) s += (s.empty() ? "" : ",") + std::to_string(c);
    return s;
}

double secs_since(std::chrono::steady_clock::time_point t) {
    return std::chrono::duration<double>(std::chrono::steady_clock::now() - t).count();
}

/* Whether any of `cards` is a card of `need`. */
bool touches(const std::vector<int>& cards, const std::map<int, int64_t>& need) {
    for (int c : cards)
        if (need.count(c)) return true;
    return false;
}

/* The models a Resident stands for: its together group's members, or itself alone. */
std::vector<size_t> unit_ids(const Resident& r) {
    return r.members.empty() ? std::vector<size_t>{ r.id } : r.members;
}

/* The least VRAM of any of `cards`, INT64_MAX when none reports it. */
int64_t smallest_card(const std::vector<int>& cards) {
    int64_t n = INT64_MAX;
    for (int c : cards) {
        RadDeviceProps p{};
        if (rad_dev_props(c, &p) == RAD_OK && p.vram_bytes > 0) n = std::min(n, p.vram_bytes);
    }
    return n;
}

/* One number from a sysfs file, -1 when the file cannot be read. */
double sysfs_number(const std::string& path) {
    std::ifstream f(path);
    double v = -1;
    return f >> v ? v : -1;
}

/* A card's temperature in millidegrees: the sensor its driver labels `junction`, else temp1. amdgpu
 * labels three, edge (temp1), junction and mem, and throttles on the junction, the hottest spot on
 * the die: under a decode load an R9700 read 56 C at the edge and 75-77 C at the junction. A driver
 * that labels none, or no junction, keeps temp1. -1 when neither can be read. */
double card_temp_mc(const std::string& hwmon) {
    for (int i = 1; i <= 8; ++i) {
        const std::string t = hwmon + "/temp" + std::to_string(i);
        std::ifstream f(t + "_label");
        std::string label;
        if (!(f >> label)) continue;
        if (label != "junction") continue;
        if (const double mc = sysfs_number(t + "_input"); mc >= 0) return mc;
        break;
    }
    return sysfs_number(hwmon + "/temp1_input");
}

/* The hwmon sensor `<kind>N_input` whose `<kind>N_label` reads `label`, -1 when none does. amdgpu
 * labels its clocks (freq1 sclk, freq2 mclk) and temperatures (edge, junction, mem); the label,
 * not the index, says which is which. */
double hwmon_labelled(const std::string& hwmon, const char* kind, const char* label) {
    for (int i = 1; i <= 8; ++i) {
        const std::string t = hwmon + "/" + kind + std::to_string(i);
        std::ifstream f(t + "_label");
        std::string l;
        if (!(f >> l) || l != label) continue;
        return sysfs_number(t + "_input");
    }
    return -1;
}

/* The current level of a pp_dpm_* clock table, in MHz: the line the driver marks with `*`
 * ("1: 2683Mhz *"). -1 when the file cannot be read or marks no line. */
double dpm_current_mhz(const std::string& path) {
    std::ifstream f(path);
    std::string line;
    while (std::getline(f, line)) {
        if (line.find('*') == std::string::npos) continue;
        const size_t colon = line.find(':');
        if (colon == std::string::npos) return -1;
        char* end = nullptr;
        const double v = std::strtod(line.c_str() + colon + 1, &end);
        return end != line.c_str() + colon + 1 ? v : -1;
    }
    return -1;
}

/* What the driver reports of a card right now: busy shares, power, temperatures, clocks and fan, on
 * the routes of a dashboard being watched and nowhere on a request's path. A figure the driver does
 * not report adds no key: mem_busy_percent is missing on some amdgpu and kernel pairs, and a card
 * with no fan of its own (a passive one) has no pwm1. The clocks are the hwmon averages, else the
 * current DPM level, which is coarser: a level is a ceiling the firmware may run under. */
bool card_suspended(int card) {
    const std::string bdf = dev_pci_address(card);
    if (bdf.empty()) return false;
    std::ifstream in("/sys/bus/pci/devices/" + bdf + "/power/runtime_status");
    std::string st;
    return (in >> st) && st == "suspended";
}

void card_telemetry(int card, json& o) {
    if (card_suspended(card)) {
        o["suspended"] = true;
        o["busy"] = 0.0;
        return;
    }
    namespace fs = std::filesystem;
    const std::string bdf = dev_pci_address(card);
    if (bdf.empty()) return;
    const std::string dev = "/sys/bus/pci/devices/" + bdf;
    if (const double busy = sysfs_number(dev + "/gpu_busy_percent"); busy >= 0) o["busy"] = busy / 100.0;
    if (const double busy = sysfs_number(dev + "/mem_busy_percent"); busy >= 0) o["mem_busy"] = busy / 100.0;
    double sclk_hz = -1, mclk_hz = -1;
    std::error_code ec;
    for (const auto& h : fs::directory_iterator(dev + "/hwmon", ec)) {
        const std::string hp = h.path().string();
        double uw = sysfs_number(hp + "/power1_average");
        if (uw < 0) uw = sysfs_number(hp + "/power1_input");
        if (uw >= 0) o["power_w"] = uw / 1e6;
        if (const double mc = card_temp_mc(hp); mc >= 0) o["temp_c"] = mc / 1000.0;
        if (const double mc = hwmon_labelled(hp, "temp", "mem"); mc >= 0) o["temp_mem_c"] = mc / 1000.0;
        sclk_hz = hwmon_labelled(hp, "freq", "sclk");
        mclk_hz = hwmon_labelled(hp, "freq", "mclk");
        const double pwm = sysfs_number(hp + "/pwm1"), pwm_max = sysfs_number(hp + "/pwm1_max");
        if (pwm >= 0 && pwm_max > 0) o["fan_pct"] = std::min(100.0, pwm / pwm_max * 100.0);
        else if (const double rpm = sysfs_number(hp + "/fan1_input"); rpm >= 0) o["fan_rpm"] = rpm;
        break;
    }
    const double sclk = sclk_hz >= 0 ? sclk_hz / 1e6 : dpm_current_mhz(dev + "/pp_dpm_sclk");
    const double mclk = mclk_hz >= 0 ? mclk_hz / 1e6 : dpm_current_mhz(dev + "/pp_dpm_mclk");
    if (sclk >= 0) o["sclk_mhz"] = sclk;
    if (mclk >= 0) o["mclk_mhz"] = mclk;
}

/* A fleet's hardware queues are opened while their card has room, never on a full one.
 *
 * A new queue's context save area is a range of shared virtual memory that the driver prefetches
 * into VRAM while it holds the process's memory map lock. On a full card that prefetch evicts
 * another such range and waits for the eviction, whose worker needs the same lock: with any other
 * thread waiting to change the map, neither moves until a kernel timeout, minutes later. A fleet's
 * cards fill up, and its restores open streams, so a queue opened late is opened on a full card.
 *
 * Closing a drained stream keeps its queue for the card's next stream, so a stream opens a queue
 * only when none is kept. A card therefore holds kReserveQueues kept ones whenever room was to be
 * had: at the start, and again before every load, when the room made for the model is still free
 * (Fleet::reopen_queues). The model's own streams take from them as it starts (two a rank, a
 * third where it runs a second lane), and what is left serves the streams of a restore and its
 * fills, which live for seconds. Each queue takes about 41 MiB of VRAM for as long as it is open
 * (24 of them 0.99 GiB of a card, measured), so no more are opened ahead once a card has
 * kMaxQueuesAhead: a file with that many streams at once opens the rest as its streams ask.
 * One model never parks, so its cards see no restores and it opens what it uses.
 *
 * A model that leaves a card quiet closes them back to what the fleet keeps at its tightest, on a
 * park as on an unload, so the reserve is never the reason the next entry cannot land: an entry
 * that claims a whole card (`gpu-memory-mib`) is short of exactly the reserve's bytes on its way
 * back on, and the card is emptiest, and so the safest moment to open late, the moment it is left.
 * The next bring-up opens what its own reservation leaves room for (Fleet::reopen_queues clips on
 * it).
 *
 * `memory.queue-reserve` sets this reserve from the file (Fleet::queue_reserve_), for a fleet whose
 * entries claim whole cards; the tightest value stays 1, since a card with nothing ready opens its
 * next stream's queue on whatever the resident model has left of the card, which is the case this
 * reserve exists to avoid. */
constexpr int64_t kQueueBytes     = 41 * kMiB;
constexpr int     kReserveQueues  = 8;
constexpr int     kMaxQueuesAhead = 24;
/* What a model that needs nearly all of its cards leaves kept (Fleet::close_idle_queues), and what
 * a model leaves on the cards it goes away from; the fleet clamps it to its own reserve. */
constexpr int     kKeepQueues     = 4;
static_assert(kMaxQueuesAhead == 24, "config.cpp bounds memory.queue-reserve at 24, this ceiling");

/* `more` queues opened on card `c` beside the `idle` it keeps; how many were. A stream takes a
 * kept queue before it opens one, so the kept ones are held while the new ones are opened. */
int open_queues(int c, int more, int idle) {
    const int was = dev_current();
    if (more <= 0 || rad_dev_set(c) < 0) return 0;
    std::vector<RadStream> st((size_t)(more + idle), nullptr);
    size_t made = 0;
    while (made < st.size() && rad_stream_create(&st[made], 0) == RAD_OK) ++made;
    const int opened = std::max((int)made - idle, 0);
    if (made < st.size())
        RAD_WARN("fleet: card %d opened %d of %d queues ahead of its streams (%s)", c, opened, more,
                 rad_dev_last_error());
    for (size_t k = 0; k < made; ++k) rad_stream_destroy(st[k]);
    if (was >= 0) (void)rad_dev_set(was);
    return opened;
}

/* A flag raised for the life of a scope. */
struct Raised {
    std::atomic<bool>& f;
    explicit Raised(std::atomic<bool>& x) : f(x) { f.store(true); }
    ~Raised() { f.store(false); }
};

/* A count of work in flight, held for the life of a scope. */
struct InFlight {
    std::atomic<int>& n;
    explicit InFlight(std::atomic<int>& x) : n(x) { n.fetch_add(1); }
    ~InFlight() { n.fetch_sub(1); }
};

/* Set when a background write's thread returns, whichever way it returns. */
struct SetOnExit {
    std::atomic<bool>& e;
    ~SetOnExit() { e.store(true, std::memory_order_release); }
};

/* Re-entrant clock for swap-hold: the outermost wait starts it and clears it on exit. */
struct WaitClock {
    std::atomic<uint64_t>& t;
    bool mine = false;
    explicit WaitClock(std::atomic<uint64_t>& at) : t(at) {
        uint64_t zero = 0;
        mine = t.compare_exchange_strong(zero, rad_mono_ns());
    }
    ~WaitClock() { if (mine) t.store(0); }
};

}  // namespace

std::string unsupported(const FleetConfig& fc) {
    std::string out;
    auto add = [&](const std::string& k) { out += (out.empty() ? "" : ", ") + k; };
    for (const ModelEntry& m : fc.models) {
        if (m.flex.kv_weight != 1.0) add("models." + m.name + ".flex.kv.weight");
        if (m.park.vram != ParkSpec::Vram::None) add("models." + m.name + ".park.vram");
    }
    return out;
}

namespace {

/* The host memory still to be had, in bytes: the host's MemAvailable, or less where a memory
 * cgroup the process is in (a container's --memory) leaves less, since its OOM killer acts on
 * the cgroup's limit whatever the host has free. A park never leaves less than the host floor
 * (memory.host-floor-mib, Fleet::host_floor_) of it, whatever the budget says: pinned pages cannot
 * be reclaimed, and a host out of them stops responding. */
int64_t host_available() {
    long long kb = -1;
    if (FILE* f = std::fopen("/proc/meminfo", "r")) {
        char line[256];
        while (std::fgets(line, sizeof line, f))
            if (std::sscanf(line, "MemAvailable: %lld kB", &kb) == 1) break;
        std::fclose(f);
    }
    return std::min(kb < 0 ? INT64_MAX : (int64_t)kb * 1024, cgroup_least_room());
}
/* Host room a fill from the drive leaves for the next load's pools and staging. */
constexpr int64_t kFillSlack = (int64_t)2 << 30;
/* dev_page_promote's unit: the paging chunk. */
constexpr int64_t kPromoteChunk = (int64_t)64 << 20;

class Fleet final {
public:
    explicit Fleet(FleetConfig fc);
    int run();

private:
    friend struct FleetConfigCheckTestAccess;
    friend struct FleetHostFillTestAccess;
    friend struct FleetHostFloorTestAccess;
    friend struct FleetResolveTestAccess;
    friend struct FleetLoadCancelTestAccess;
    friend struct FleetLoadRetryTestAccess;
    friend struct FleetMemoryTestAccess;
    friend struct FleetReloadTestAccess;
    friend struct FleetStatusMetadataTestAccess;
    friend struct FleetSwapHoldTestAccess;
    friend struct FleetWaitOrderTestAccess;
    friend struct FleetKeysTestAccess;
    friend struct FleetPinsTestAccess;
    struct Model;

    /* The broker one load hands its engine: the fleet's grant, for that model. */
    struct LoadBroker final : VramBroker {
        Fleet* f = nullptr;
        Model* m = nullptr;
        int grant(const VramAsk& ask, VramGrant* g, std::string* why) override { return f->grant(*m, ask, g, why); }
        bool host_room(int64_t bytes) override {
            return f->load_host_room(*m, bytes, 0, /*reserve=*/true);
        }
        bool host_pools_room() override {
            const int64_t own = m->pools_held.load();
            return f->load_host_room(*m, own, own);
        }
        int64_t host_margin() override {
            return f->host_floor_ + std::max<int64_t>(f->host_reserve_.load() - m->pools_held.load(), 0);
        }
        int64_t flex_kv_max_tokens() override {
            return m->entry.flex.kv_max_tokens >= 0 ? m->entry.flex.kv_max_tokens : -1;
        }
        bool    flex_grow(const std::vector<int>& c, int64_t b) override { return f->flex_grow(c, b); }
        void    flex_done() override { f->flex_done(); }
        int64_t flex_room(const std::vector<int>& c) override { return f->flex_room(c); }
        int64_t flex_experts_max_bytes() override {
            return m->entry.flex.experts_max_mib >= 0 ? m->entry.flex.experts_max_mib * kMiB : -1;
        }
    };

    /* What a model is doing, at most one thing at a time, so no other work on it starts meanwhile.
     * kEvict: it leaves or gives room (its ttl ran out, an admin park, or another worker taking
     * room from it). */
    enum Op { kIdle = 0, kLoad, kRestore, kEvict, kUnload, kFill, kYield };
    /* Who asked a load or restore to stop: none, an admin load's client that left (it stops only
     * if still nothing demands the model at its next safe point), the same once that point has
     * stopped it (it stays stopped), or an unload (it stops). */
    enum Cancel { kCancelNone = 0, kCancelUnwanted, kCancelStopped, kCancelAlways };

    struct Model {
        ModelEntry entry;
        std::shared_ptr<Engine>            engine;
        std::unique_ptr<LoadBroker>        broker;
        std::thread                        serve;
        std::shared_ptr<std::atomic<bool>> ended;
        std::atomic<int>                   op{ kIdle };
        std::atomic<bool>                  waiting{ false };   /* in make_room_waiting */
        std::atomic<bool>                  waiting_host{ false };   /* in load_host_room's wait */
        /* When this model began waiting for room (VRAM or host), 0 while it is not waiting. */
        std::atomic<uint64_t>              wait_since_ns{ 0 };
        /* Loaded by the warm-up and named by no request since (§8.6): its load takes room only
         * from free memory and other such models, and gives up quietly where there is none. */
        std::atomic<bool>                  warm{ false };
        uint64_t                           warm_uses = 0;      /* its uses (leases) when the warm-up began it */
        /* Between its engine's creation and its grant: a load waiting for the bring-up lock that
         * a granting load holds, so never something that grant may wait for. */
        std::atomic<bool>                  starting{ false };
        /* What host_reserve_ counts for this model's load in flight. */
        std::atomic<int64_t>               pools_held{ 0 };
        /* Its grant found the room held by loads still waiting for the bring-up lock it held:
         * the start ends, and the load is asked for again once they are in. */
        std::atomic<bool>                  room_retry{ false };
        int                                room_retries = 0;
        /* Its load ended to start again: asked for once its op is idle, since the loop passes
         * over a demand for a model that is loading. */
        bool                               load_again = false;
        /* Its start's host memory can never be had (never_fits): why, for its failure. */
        std::string                        no_room;
        /* no_room's kind: a pinned keeper makes the verdict deterministic-until-the-operator-acts
         * — nothing frees on its own, so the front's wait-and-hope for transient memory pressure
         * is pure friction. The failure is coded pinned_conflict, which waits out nothing. */
        bool                               no_room_by_pin = false;
        /* Its load or restore is to stop at its next safe point (cancel_load, stop_here): a
         * Cancel; cleared, under mu_, as the op ends (finish_cancel). */
        std::atomic<int>                   cancel{ 0 };
        std::thread                        worker;
        uint64_t                           seq = 0;
        /* Under mu_ (HTTP threads read them). */
        std::vector<int> cards, last_cards;
        int64_t     charge = 0;          /* largest fixed charge, for load and scalar reports */
        std::map<int, int64_t> card_charge; /* fixed charge by card */
        int64_t     claim = 0;           /* its grant, or the guess before one */
        /* A one-step model serving with weights read in place from host memory because its cards
         * had no room for them (§7.5): they are not room owed to its cards, and they move on only
         * into free memory. */
        bool        in_place = false;
        double      load_s = 0, park_s = 0, restore_s = 0;
        int64_t     filled = 0;          /* bytes read into host memory from the disk tier, this park */
        int64_t     max_in_flight_override = 0; /* set via POST /admin/models/<name>/max-in-flight */
        uint64_t    promote_ns = 0;      /* when a pass last tried to move its live rest onto the cards */
        double      fill_s = 0;
        /* kYield: what to free on each card, and for whose experts (Fleet::xflex_tick). */
        std::map<int, int64_t> yield_want;
        std::string yield_for;
        uint64_t    yield_ns = 0;         /* when it was last asked to yield */
        int64_t     loads = 0, unloads = 0, failures = 0, parks = 0, restores = 0;
        std::string error, error_code;
        bool        resident = false;    /* serving */
        bool        parked = false;      /* held, with part or all of it off the cards */
        int64_t     cancels = 0;         /* loads and restores stopped by cancel_load */
        std::map<int, int64_t> out;      /* parked: bytes off each card */
        uint64_t    parked_ns = 0;
        uint64_t    on_ns = 0;            /* when it last came onto its cards (load or restore) */
        /* Seconds its last page-in took: with what a park would write, a model whose way out and
         * back costs more than loading it again unloads instead of parking (Fleet::park). */
        double      trip_s = 0;
        /* memory.disk-tier: the background write of its parked host copies (dev_page_spill). */
        mutable std::mutex spill_mu;
        std::thread spill;
        std::shared_ptr<std::atomic<bool>> spill_abort, spill_done;
        std::shared_ptr<std::atomic<bool>> spill_end;   /* its thread has returned, done or not */
        std::atomic<bool> pinned{ false };

        /* Fresh flags for a new background write (caller holds spill_mu). */
        void new_spill_flags() {
            spill_abort = std::make_shared<std::atomic<bool>>(false);
            spill_done = std::make_shared<std::atomic<bool>>(false);
            spill_end = std::make_shared<std::atomic<bool>>(false);
        }
        /* Its background work (a spill, or a live restore's rest moving on) is still running. */
        bool spilling() const {
            std::lock_guard<std::mutex> lk(spill_mu);
            return spill.joinable() && spill_end && !spill_end->load(std::memory_order_acquire);
        }
        int64_t charge_on(int card) const {
            const auto it = card_charge.find(card);
            return it == card_charge.end() ? charge : it->second;
        }

        int64_t most_on() const {
            int64_t bytes = 0;
            for (int c : cards) {
                const auto it = out.find(c);
                const int64_t away = parked && it != out.end() ? it->second : 0;
                bytes = std::max(bytes, charge_on(c) - away);
            }
            return bytes;
        }

        /* The most of it parked off any one card. */
        int64_t most_out() const {
            int64_t o = 0;
            for (auto& [c, n] : out) o = std::max(o, n);
            return o;
        }
    };

    /* A load in flight: its claim on each card until its start returns, less what its engine has
     * allocated so far (dev_owner_bytes), so other loads and restores do not plan into it. */
    struct Reservation {
        const Model* m = nullptr;
        int owner = 0;
        std::vector<int> cards;
        int64_t claim = 0;
        std::vector<int64_t> expert_extra; /* bytes in cards order, empty for a common claim */
    };

    void   loop();
    Model* find(const std::string& name);
    Model* resolve(const std::string& name, bool* ambiguous = nullptr);
    std::vector<std::string> alias_claimants(const std::string& name);
    void   demand(const std::string& name);
    void   post(std::function<void(bool)> f);
    bool   start_op(Model& m, int op);
    void   load_op(Model& m);
    void   restore_op(Model& m);
    void   park_op(Model& m, const std::string& why);
    void   fill_op(Model& m);
    bool   quiet();
    void   warm_tick();
    void   fill_tick();
    void   promote_tick();
    /* An idle model makes way for a busy tiered model's experts (§6.7). */
    void   xflex_tick();
    /* Tells the Front which pool members have room (§8.5): room_beside_busy for each. */
    void   pool_tick();
    /* Whether `m`, not serving, could come onto its cards now without a busy model leaving: the
     * plan its load would make with every busy model kept, and no busy exclusive partner. */
    bool   room_beside_busy(Model& m, const std::vector<CardRoom>* cached_rooms = nullptr);
    void   yield_op(Model& m);
    int    grant(Model& m, const VramAsk& ask, VramGrant* grant, std::string* why);
    bool   flex_grow(const std::vector<int>& cards, int64_t bytes);
    void   flex_done();
    void   settle_flex();
    int64_t flex_room(const std::vector<int>& cards);

    /* Room decisions; under room_mu_. */
    int    make_room(Model& m, const std::map<int, int64_t>& need, std::string* why);
    /* make_room, retried while what stands in the way is passing (another model loading,
     * restoring or leaving on those cards, or its reserved room), up to the load timeout (or
     * `max_ms`, when shorter). Called without room_mu_ held. `commit` runs under the room lock in
     * the same hold as the make_room that found the room, so no other load can take that room
     * before the caller's reservation says it is taken. */
    int    make_room_waiting(Model& m, const std::map<int, int64_t>& need, std::string* why,
                             const std::function<void()>& commit = {}, int64_t max_ms = -1,
                             const std::function<bool()>& fallback = {});
    /* 2: something on those cards is passing (a load, restore or park in flight, reserved room, a
     * model inside its quantum, the exclusive partner it gives way to); 1: only other models
     * waiting for room are; 0: nothing. */
    int    passing_on(const Model& m, const std::map<int, int64_t>& need);
    /* Whether `m`, on its cards and serving, is inside its quantum: the time it keeps its cards
     * against other models' demands once it came on, so a model under load serves a batch
     * instead of giving its cards back for each request of another (ping-pong). Four times what
     * coming back costs it, within [5 s, 30 s]. */
    bool   in_quantum(const Model& m, const server::Front::Activity& a, uint64_t now) const;
    /* in_quantum, or swap-hold: `m` is busy and `waiter` has waited less than swap-hold. */
    bool   swap_held(const Model& m, const server::Front::Activity& a, const Model* waiter, uint64_t now) const;
    bool   take_from(Model& victim, const std::map<int, int64_t>& want, const std::string& why);
    bool   unload(Model& m, int64_t drain_ms, const std::string& why);
    /* 1 when `want` left, 0 when less could leave (nothing more to page out), -1 when the model
     * should unload instead (a park would cost more than its reload) or the park failed. */
    int    park(Model& m, const std::map<int, int64_t>& want, const std::string& why);
    void   reclaim_flex(const Model& m, const std::map<int, int64_t>& need);
    /* Host room for `need` bytes: kept copies go, then parked copies already on disk. With `force`
     * (a load about to pin its pools), parked copies not yet on disk are written there at once,
     * or their models unload without a disk tier. */
    /* `own` is what `need` may draw on of the reservation that counts it already. */
    bool   make_host_room(int64_t need, const Model* keep, bool force = false, bool unload_parked = false,
                          bool take_busy = false, int64_t own = 0, bool evict = true);
    /* Parked models give back their snapshot stores, in `parked` order, until `need` is free. */
    bool   release_spares(const std::vector<Model*>& parked, int64_t need);
    bool   load_host_room(Model& m, int64_t need, int64_t own = 0, bool reserve = false);
    bool   loading_beside(const Model& m);
    bool   alone_on_host(const Model& m);
    bool   host_wait_ahead(const Model& m);
    std::string never_fits(const Model& m, int64_t need, bool* pin_caused = nullptr);
    /* Something waits for `m`: a request queued or in flight, an admin load still connected, or
     * its pin. Takes mu_. */
    bool   demanded(const Model& m);
    /* The operator's choice use case, scheduler-thread only: pin the choice and unpin every
     * other model in one atomic flip, collect the other residents into *retiring for the
     * caller to retire gracefully, and demand the choice's load. Eviction machinery is not
     * touched — the pin defends the choice once loaded, and the graceful retirements free
     * the room it needs. Honest residual, documented: background demand that lands during
     * the retirement window can re-queue a departing model; the choice being pinned means
     * the worst outcome is its own honest load refusal, never its eviction. */
    std::string choose(const std::string& name, std::vector<std::string>* retiring);
    void   demand_locked(const std::string& name);
    /* On the loop thread: asks the load or restore of `name` in flight to stop (Model::cancel)
     * and, when nothing demands it, drops its load not started yet. With `unwanted`, nothing at
     * all when something demands it. True when one in flight was asked. */
    bool   cancel_load(const std::string& name, bool unwanted);
    /* A safe point of a load or restore: true when it is to stop here (Model::cancel), and at
     * every later one. */
    bool   stop_here(Model& m);
    /* The load or restore asked to stop has stopped or ended; see its definition. */
    void   finish_cancel(Model& m);
    void   stay_cold(Model& m);
    int64_t host_held();
    int64_t host_room();
    void   join_spill(Model& m);
    void   start_spill(Model& m);
    /* The chunks a live restore left in host memory move onto the cards, in the background. */
    void   start_promote(Model& m);
    void   refresh_out(Model& m);
    void   wait_pages(const std::map<int, int64_t>& before, const std::map<int, int64_t>& expect);
    void   trim_spares(const std::vector<int>& cards);
    bool   card_quiet(int card, const Model* but);
    bool   card_empty(int card, const Model* but) const;
    /* Whether an op can put work on a card the model is not already on. */
    static bool op_may_place(int op);
    int    close_idle_queues(const Model& m, const std::map<int, int64_t>& need);
    void   reopen_queues(const std::vector<int>& cards);
    /* A model that leaves cards quiet closes their kept queues back to `keep`; the number closed. */
    int    trim_quiet_queues(Model& m, const std::vector<int>& cards, int keep, const char* why);

    void   fail(Model& m, const std::string& why, const char* code);
    bool   choose_cards(Model& m, const Config& cfg, std::vector<int>* out, std::string* why);
    /* The cards `m` may be placed on: its own list (models.NAME.cards), else the fleet's
     * auto-placement pool (discrete cards when discrete cards exist, so an iGPU is never auto-
     * chosen beside a dGPU unless a model explicitly pins it). */
    const std::vector<int>& default_cards() const {
        return auto_cards_.empty() ? cards_ : auto_cards_;
    }
    const std::vector<int>& cards_of(const Model& m) const {
        return m.entry.cards.empty() ? default_cards() : m.entry.cards;
    }
    /* Cards eligible for pre-opened queues at startup: the auto-placement pool plus any card
     * explicitly pinned by a configured model, preserving `cards_` order. */
    std::vector<int> startup_queue_cards() const {
        std::vector<int> out;
        auto want = [&](int c) {
            if (std::find(auto_cards_.begin(), auto_cards_.end(), c) != auto_cards_.end()) return true;
            for (const ModelEntry& e : fc_.models)
                if (std::find(e.cards.begin(), e.cards.end(), c) != e.cards.end()) return true;
            return false;
        };
        for (int c : cards_)
            if (want(c)) out.push_back(c);
        return out;
    }
    std::string arch_of(int card) const {
        auto it = card_arch_.find(card);
        return it == card_arch_.end() ? std::string() : it->second;
    }
    /* Group `cards` by GPU family (gpu_family.h: gfx1200 and gfx1201 are one family) in first-seen
     * order; each engine's TP ranks must share one family, and each rank then runs the code objects
     * built for its own card. */
    std::vector<std::vector<int>> group_by_arch(const std::vector<int>& cards) const {
        std::vector<std::string> order;
        std::map<std::string, std::vector<int>> by;
        for (int c : cards) {
            const std::string a = gfx_family_key(arch_of(c));
            if (!by.count(a)) order.push_back(a);
            by[a].push_back(c);
        }
        std::vector<std::vector<int>> groups;
        groups.reserve(order.size());
        for (const std::string& a : order) groups.push_back(std::move(by[a]));
        return groups;
    }
    std::vector<CardRoom> rooms();
    /* The bytes a model may still claim on `card`: free past the headroom and what is pending. */
    int64_t room_on(int card);
    int64_t headroom_on(int card) const;
    int64_t pending_on(int card);
    /* rooms() covers `need` on every card in it, without anything leaving. */
    bool   fits_free(const std::map<int, int64_t>& need);
    /* The least room on any of `cards`. */
    int64_t free_room(const std::vector<int>& cards);
    std::vector<Resident> residents(const Model* except);
    void   reap();
    void   ttl_tick();
    /* Why reload would refuse `text` as the fleet's file, or empty with it parsed into *out;
     * `origin` names the text in messages. Changes nothing: reload acts on it and
     * POST /admin/reload/check answers with it. */
    std::string check(const std::string& text, const std::string& origin, FleetConfig* out);
    std::string reload();
    void   stop_all();
    void   add_routes();
    /* Whether `q`'s caller may reach the fleet's admin routes: everyone who pays the api key, or
     * -- keyless -- the local operator on the three-leg rule (loopback, no foreign Origin, pinned
     * Host). One predicate, read by add_routes' guard and the front's operator rule alike. */
    bool   operator_ok(const server::HttpRequest& q) const;
    json   status(bool probe_idle_cards = true, const std::vector<server::Front::ModelView>* views = nullptr);
    void   history_loop();
    json   placement(const std::string& name);
    std::string load_progress_text(const std::string& name);
    json   describe_obj(const std::string& name);
    std::string describe(const std::string& name);
    /* Adapters a resident model serves from memory: the names /v1/models lists as its cards. */
    std::vector<std::string> adapters_of(const std::string& name);
    std::string metrics();
    std::vector<std::string> group_partners(const std::string& name, Group::Kind kind) const;
    void   keep_partners(const Model& m, std::vector<Resident>* res) const;
    std::vector<size_t> exclusive_victims(const Model& m);
    bool exclusive_partner_yields(const Model& m, std::string* who = nullptr);
    int64_t free_on(int card) const;
    bool   use_broker() const { return models_.size() > 1; }

    /* The configuration, read and replaced by the scheduler thread (and the load workers it joins
     * before a reload swaps it). Other threads read only `view_` and `op_`. */
    FleetConfig       fc_;
    /* What the HTTP threads read of fc_. `op_` never changes (reload refuses a server: change), so
     * the per-request operator rule reads it without a lock; `view_` changes on reload. */
    struct OperatorView {
        std::string              host, api_key;
        int                      port = 0;
        std::vector<std::string> allow_hosts;
        bool                     keyless_remote_access = false;
        bool                     loopback_keyless = false;
        std::vector<std::string> keyless_subnets;
    };
    struct View {
        std::vector<Group> groups;
        std::string        disk_tier, path;
        int64_t            load_timeout_ms = 0;
        int64_t            drain_timeout_ms = 0;
        int64_t            max_in_flight = 0;
    };
    const OperatorView op_;
    /* What each model did when it last opened, across restarts (server.capabilities-cache). */
    CapsCache          caps_cache_;
    /* Startup-immutable (reload refuses card-headroom-mib changes), read locklessly from engines
     * and background threads so `fc_ = std::move(nf)` in reload() cannot race on it. */
    const std::map<int, int64_t> card_headroom_mib_;
    /* memory.host-floor-mib in bytes: host memory loads and parks leave free. Startup-immutable
     * (reload refuses a change), for the same reason. */
    const int64_t      host_floor_;
    mutable std::mutex view_mu_;
    View               view_;
    View   view() const { std::lock_guard<std::mutex> lk(view_mu_); return view_; }
    void   publish_view();
    /* The dashboard's hour of history (server/history.h), sampled by history_loop(). */
    server::History   history_;
    /* Local-only alpha-tester telemetry collector (zero prompts/keys/IPs). */
    AlphaTelemetry    telemetry_;
    const std::chrono::steady_clock::time_point started_ = std::chrono::steady_clock::now();
    /* The credential store the gate authenticates against and the admin key routes manage.
     * Constructed ahead of front_ so transport_options can hand the same instance to the
     * transport — one ring per process, never two diverging copies of one file. */
    std::shared_ptr<server::Keyring> keyring_;
    server::Front     front_;
    std::vector<int>  cards_;                /* all usable cards in the fleet (incl. iGPU for pinning) */
    std::vector<int>  auto_cards_;           /* default pool for unpinned models (discrete-only when any dGPU exists) */
    std::map<int, std::string> card_arch_;   /* card ordinal -> RadDeviceProps::arch */
    std::map<int, std::string> card_name_;   /* card ordinal -> RadDeviceProps::name */
    std::map<int, int64_t>     card_vram_;   /* card ordinal -> RadDeviceProps::vram_bytes */
    int64_t           headroom_ = 96 * kMiB;
    /* memory.queue-reserve: what each card holds ready, and the most an offload or a last-resort
     * trim leaves behind (never more than the reserve, so a small reserve means small standing
     * holdings rather than a reserve the trims overshoot). */
    int               queue_reserve_ = kReserveQueues;
    int               queue_keep_    = kKeepQueues;
    /* §8.6: the models still to warm, in order (under mu_; the scheduler thread changes it). */
    std::deque<std::string> warm_;
    std::string             warming_;     /* the one loading now, under mu_ */
    std::atomic<uint64_t>   fill_wait_ns_{ 0 };   /* no host fill before this (rad_mono_ns) */
    uint64_t                xflex_ns_ = 0;        /* xflex_tick's last pass */
    uint64_t                pool_ns_ = 0;         /* pool_tick's last pass */
    int64_t                 warm_unloads_ = -1;   /* unloads when the warm-up began */
    int64_t           host_budget_ = 0;    /* memory.host-mib, or 75% of the host: all pinned memory */
    std::atomic<int64_t> host_reserve_{0}; /* host memory loads in flight will pin */
    std::atomic<int>  loads_in_flight_{0};
    std::atomic<uint64_t> seq_{0};

    mutable std::mutex mu_;
    std::condition_variable cv_;
    std::recursive_mutex room_mu_;
    std::mutex          flex_mu_;
    std::atomic<int>    flex_landing_{0};   /* flex_grow grants not yet backed (flex_done) */
    std::map<int, int64_t> flex_pending_;   /* under flex_mu_: bytes granted since flex_landing_>0 */
    std::vector<std::unique_ptr<Model>> models_;
    std::vector<std::string>            demands_;
    bool                                loop_stopped_ = false;
    std::deque<std::function<void(bool)>> cmds_;
    std::vector<Reservation>            reserved_;   /* under mu_ */
    /* Under mu_: admin load requests still connected and waiting, by model. */
    std::map<std::string, int>          admin_waits_;
    /* Loop thread: demands cancel_load dropped, taken out of the round's work. */
    std::vector<std::string>            dropped_;
};

Fleet::Fleet(FleetConfig fc)
    : fc_(std::move(fc)),
      op_{ fc_.models.front().cfg.host, fc_.models.front().cfg.api_key,
           fc_.models.front().cfg.port,
           fc_.models.front().cfg.allow_hosts, fc_.models.front().cfg.keyless_remote_access,
           fc_.models.front().cfg.loopback_keyless, fc_.models.front().cfg.keyless_subnets },
      caps_cache_(fc_.capabilities_cache),
      card_headroom_mib_(fc_.card_headroom_mib),
      host_floor_(fc_.host_floor_mib * kMiB),
      keyring_(server::keyring_open(fc_.models.front().cfg.api_key, fc_.keyring_path)),
      front_(transport_options(fc_, keyring_), fc_.keepalive_ms) {
    publish_view();
    telemetry_.init();
    dev_stuck_exit_ms.store(fc_.stuck_exit_ms, std::memory_order_relaxed);
    dev_pinned_numa_node.store(fc_.pinned_numa_node, std::memory_order_relaxed);
    sweep_buffers_keep(fc_.keep_sweep_buffers_enabled());
    if (fc_.pinned_numa_node >= 0)
        RAD_INFO("memory: pinned host memory prefers NUMA node %d (memory.pinned-numa-node), "
                 "not the node nearest each card", fc_.pinned_numa_node);
    bool any = false;
    int64_t head = 0;
    for (const ModelEntry& e : fc_.models) {
        models_.push_back(std::make_unique<Model>());
        models_.back()->entry = e;
        models_.back()->pinned.store(e.pin, std::memory_order_release);
        if (!e.cfg.given.count("--gpu-memory-mib")) {
            head = std::max(head, e.cfg.gpu_headroom_mib * kMiB);
            any = true;
        }
    }
    if (any) headroom_ = head;
    if (fc_.queue_reserve > 0) {
        queue_reserve_ = (int)std::min<int64_t>(fc_.queue_reserve, kMaxQueuesAhead);
        queue_keep_ = std::min(kKeepQueues, queue_reserve_);
    }
    const long pages = sysconf(_SC_PHYS_PAGES), page = sysconf(_SC_PAGE_SIZE);
    const int64_t host = pages > 0 && page > 0 ? (int64_t)pages * page : 0;
    const int64_t room = std::min(host, cgroup_least_room());
    if (fc_.host_mib > 0) {
        host_budget_ = fc_.host_mib * kMiB;
    } else {
        /* Three quarters of the host for everything the process pins (parked copies and the
         * engines' own pinned pools); the rest is the system's. Loads read the container with
         * direct I/O, so the page cache needs little, and host_room keeps the host floor of
         * MemAvailable free whatever the budget says. In a memory cgroup with less room than the
         * host has (a container's --memory), three quarters of that room. */
        host_budget_ = room / 4 * 3;
    }
    /* The floor holds while the fleet serves more than one model (use_broker); a reload can add
     * the second, so the file's value is checked whatever the count. A floor the host cannot leave
     * free pins nothing: every load is refused, each with the floor as its reason, and this says
     * so once before the first. */
    if (room > 0 && host_floor_ >= room)
        RAD_WARN("memory: memory.host-floor-mib keeps %s of host memory free and %s has %s: while "
                 "more than one model is configured, no model can pin host memory and every load "
                 "will be refused", humanb(host_floor_).c_str(),
                 room < host ? "the process's memory cgroup" : "the host", humanb(room).c_str());
    else if (fc_.host_floor_mib < kDefaultHostFloorMib)
        RAD_WARN("memory: the fleet keeps %s of host memory free beside what it pins "
                 "(memory.host-floor-mib, while more than one model is configured), below the "
                 "default %s; pinned memory cannot be reclaimed, so with too little free while "
                 "models swap the host can stop responding",
                 humanb(host_floor_).c_str(), humanb(kDefaultHostFloorMib * kMiB).c_str());
}

void Fleet::publish_view() {
    View v{ fc_.groups, fc_.disk_tier, fc_.path, fc_.load_timeout_ms, fc_.drain_timeout_ms,
            fc_.max_in_flight };
    std::lock_guard<std::mutex> lk(view_mu_);
    view_ = std::move(v);
}

Fleet::Model* Fleet::find(const std::string& name) {
    for (auto& m : models_)
        if (m->entry.name == name) return m.get();
    return nullptr;
}

/* What the operator means by `name`: the entry whose id it is, else the one entry declaring it
 * as an alias — the same resolution inference applies, so admin actions answer the names the
 * API answers to. An alias exactly equal to an entry's id names that entry. Several entries
 * claiming one alias is a misconfiguration: nothing resolves (`*ambiguous` set), because acting
 * on whichever matched first could evict the wrong model. Same locking contract as find(). */
Fleet::Model* Fleet::resolve(const std::string& name, bool* ambiguous) {
    if (ambiguous) *ambiguous = false;
    if (Model* exact = find(name)) return exact;
    Model* hit = nullptr;
    for (auto& m : models_) {
        const auto& as = m->entry.aliases;
        if (std::find(as.begin(), as.end(), name) == as.end()) continue;
        if (hit) {
            if (ambiguous) *ambiguous = true;
            return nullptr;
        }
        hit = m.get();
    }
    return hit;
}

/* The entries claiming `name` as an alias, for the ambiguity error. Same locking contract. */
std::vector<std::string> Fleet::alias_claimants(const std::string& name) {
    std::vector<std::string> out;
    for (auto& m : models_) {
        const auto& as = m->entry.aliases;
        if (std::find(as.begin(), as.end(), name) != as.end()) out.push_back(m->entry.name);
    }
    return out;
}

void Fleet::demand_locked(const std::string& name) {
    /* mu_ is already held — the pin flip and the demand of a choose are one atomic act. */
    if (std::find(demands_.begin(), demands_.end(), name) == demands_.end()) demands_.push_back(name);
    cv_.notify_all();
}

void Fleet::demand(const std::string& name) {
    std::lock_guard<std::mutex> lk(mu_);
    demand_locked(name);
}

void Fleet::post(std::function<void(bool)> f) {
    {
        std::lock_guard<std::mutex> lk(mu_);
        if (!loop_stopped_) {
            cmds_.push_back(std::move(f));
            cv_.notify_all();
            return;
        }
    }
    f(false);
}

int64_t Fleet::free_on(int card) const {
    RadDeviceProps p{};
    if (rad_dev_props(card, &p) < 0) return 0;
    return p.vram_free;
}

int64_t Fleet::pending_on(int card) {
    int64_t n = 0;
    std::lock_guard<std::mutex> lk(mu_);
    for (const Reservation& r : reserved_) {
        const auto it = std::find(r.cards.begin(), r.cards.end(), card);
        if (r.claim <= 0 || it == r.cards.end()) continue;
        const int64_t extra = r.expert_extra.empty() ? 0 : r.expert_extra[it - r.cards.begin()];
        n += std::max<int64_t>(r.claim + extra -
                              (r.owner ? dev_owner_bytes(r.owner, card) : 0), 0);
    }
    /* A serving model's chunks still read from host memory are on their way back to this card,
     * unless they stay there until free memory takes them (in place, §7.5). */
    for (const auto& m : models_)
        if (m->engine && m->resident && !m->parked && !m->in_place)
            n += dev_page_live_bytes(m->engine->owner(), card);
    return n;
}

/* Read MemTotal from /proc/meminfo once (bytes), or -1 if unreadable. */
static int64_t fleet_mem_total_bytes() {
    static const int64_t cached = []() -> int64_t {
        FILE* f = std::fopen("/proc/meminfo", "r");
        if (!f) return -1;
        char buf[256];
        int64_t bytes = -1;
        while (std::fgets(buf, sizeof buf, f)) {
            long long kb = 0;
            if (std::sscanf(buf, "MemTotal: %lld kB", &kb) == 1 && kb > 0) {
                bytes = (int64_t)kb * 1024;
                break;
            }
        }
        std::fclose(f);
        return bytes;
    }();
    return cached;
}

/* What a card keeps free: its own reserve where memory.card-headroom-mib names it, else the
 * headroom every card keeps (or 1/8 of system RAM on integrated GPUs, matching single-engine
 * vram_budget's host reserve on unified memory). */
int64_t Fleet::headroom_on(int card) const {
    const auto it = card_headroom_mib_.find(card);
    if (it != card_headroom_mib_.end()) return it->second * kMiB;
    int64_t h = headroom_;
    if (dev_integrated(card)) {
        const int64_t mem = fleet_mem_total_bytes();
        if (mem > 0) h = std::max(h, mem / 8);
    }
    return h;
}

int64_t Fleet::room_on(int card) {
    return std::max<int64_t>(free_on(card) - headroom_on(card) - pending_on(card), 0);
}

std::vector<CardRoom> Fleet::rooms() {
    std::vector<CardRoom> v;
    for (int c : cards_) v.push_back({ c, room_on(c) });
    return v;
}

bool Fleet::fits_free(const std::map<int, int64_t>& need) {
    for (const CardRoom& r : rooms())
        if (const auto it = need.find(r.card); it != need.end() && it->second > r.free) return false;
    return true;
}

int64_t Fleet::free_room(const std::vector<int>& cards) {
    int64_t n = INT64_MAX;
    for (const CardRoom& r : rooms())
        if (std::find(cards.begin(), cards.end(), r.card) != cards.end()) n = std::min(n, r.free);
    return n == INT64_MAX ? 0 : n;
}

std::vector<Resident> Fleet::residents(const Model* except) {
    std::vector<Resident> v;
    const uint64_t now = rad_mono_ns();
    /* The Front's activity is read without mu_ held: the Front calls demand() under its own lock,
     * so taking the two the other way round could deadlock. */
    std::vector<server::Front::Activity> act(models_.size());
    for (size_t i = 0; i < models_.size(); ++i) act[i] = front_.activity(models_[i]->entry.name);
    std::lock_guard<std::mutex> lk(mu_);
    for (size_t i = 0; i < models_.size(); ++i) {
        const Model& m = *models_[i];
        if (&m == except || !m.engine || (!m.resident && !m.parked)) continue;
        if (m.op.load() != kIdle) continue;   /* busy with work of its own */
        const server::Front::Activity& a = act[i];
        Resident r;
        r.id = i;
        r.cards = m.cards;
        /* A parked model gives only what of it is still pageable on each card: the rest is small
         * allocations that leave only with the whole model (make_room's last resort). */
        const std::map<int, int64_t> mapped =
            m.parked ? dev_page_mapped_bytes(m.engine->owner()) : std::map<int, int64_t>{};
        for (int c : m.cards) {
            const auto it = mapped.find(c);
            /* Weights read in place are not on the card, and not owed to it. */
            const int64_t away = m.in_place ? dev_page_live_bytes(m.engine->owner(), c) : 0;
            r.charges.push_back(m.parked ? (it == mapped.end() ? 0 : it->second)
                                         : m.charge_on(c) + m.engine->flex_bytes() - away);
        }
        r.charge = r.charges.empty() ? 0 : r.charges[0];
        r.parked = m.parked;
        r.priority = m.entry.priority;
        r.pin = m.entry.pin;
        r.busy = a.leases > 0 || a.waiting > 0;
        r.keep = swap_held(m, a, except, now);
        r.idle_s = a.last_used_ns && now > a.last_used_ns ? (double)(now - a.last_used_ns) * 1e-9 : 0;
        r.restore_s = m.parked ? std::max(m.restore_s, 0.1) : (m.load_s > 0 ? m.load_s : 5.0);
        v.push_back(r);
    }
    /* A together group leaves as one (docs/MULTIMODEL.md §8.5). */
    for (const Group& g : fc_.groups) {
        if (g.kind != Group::Kind::Together) continue;
        std::vector<size_t> at;
        for (size_t i = 0; i < v.size(); ++i) {
            bool match = false;
            for (size_t id : unit_ids(v[i])) {
                if (std::find(g.members.begin(), g.members.end(), models_[id]->entry.name) !=
                    g.members.end()) {
                    match = true;
                    break;
                }
            }
            if (match) at.push_back(i);
        }
        if (at.size() < 2) continue;
        Resident u = v[at[0]];
        u.members.clear();
        u.charges.clear();
        u.cards.clear();
        std::map<int, int64_t> per;
        for (size_t i : at) {
            const Resident& r = v[i];
            const std::vector<size_t> ids = unit_ids(r);
            u.members.insert(u.members.end(), ids.begin(), ids.end());
            for (int c : r.cards) per[c] += r.gives(c);
            u.priority = std::max(u.priority, r.priority);
            u.pin = u.pin || r.pin;
            u.busy = u.busy || r.busy;
            u.keep = u.keep || r.keep;
            u.parked = u.parked && r.parked;
            u.idle_s = std::min(u.idle_s, r.idle_s);
            if (i != at[0]) u.restore_s += r.restore_s;
        }
        for (auto& [c, b] : per) { u.cards.push_back(c); u.charges.push_back(b); }
        for (size_t k = at.size(); k-- > 0;) v.erase(v.begin() + (long)at[k]);
        v.push_back(u);
    }
    return v;
}

void Fleet::keep_partners(const Model& m, std::vector<Resident>* res) const {
    const std::vector<std::string> partners = group_partners(m.entry.name, Group::Kind::Together);
    for (Resident& r : *res) {
        for (size_t id : unit_ids(r))
            if (std::find(partners.begin(), partners.end(), models_[id]->entry.name) != partners.end())
                r.keep = true;
    }
}

std::vector<std::string> Fleet::group_partners(const std::string& name, Group::Kind kind) const {
    std::vector<std::string> out;
    for (const Group& g : view().groups) {
        if (g.kind != kind) continue;
        if (std::find(g.members.begin(), g.members.end(), name) == g.members.end()) continue;
        for (const std::string& o : g.members)
            if (o != name && std::find(out.begin(), out.end(), o) == out.end()) out.push_back(o);
    }
    return out;
}

std::vector<size_t> Fleet::exclusive_victims(const Model& m) {
    std::vector<size_t> forced;
    std::lock_guard<std::mutex> lk(mu_);
    for (const std::string& p : group_partners(m.entry.name, Group::Kind::Exclusive))
        for (size_t i = 0; i < models_.size(); ++i)
            if (models_[i]->entry.name == p && models_[i]->engine && !models_[i]->parked)
                forced.push_back(i);
    return forced;
}

bool Fleet::exclusive_partner_yields(const Model& m, std::string* who) {
    auto has_reservation = [&](const Model* target) {
        std::lock_guard<std::mutex> lk(mu_);
        for (const Reservation& r : reserved_)
            if (r.m == target && r.claim > 0) return true;
        return false;
    };
    const bool m_committed = m.starting.load() || m.pools_held.load() > 0 || has_reservation(&m);
    for (const std::string& p : group_partners(m.entry.name, Group::Kind::Exclusive)) {
        Model* pm = find(p);
        if (!pm || pm == &m) continue;
        const int pop = pm->op.load();
        if (pop != kLoad && pop != kRestore) continue;
        const bool pm_committed =
            pm->starting.load() || pm->pools_held.load() > 0 || has_reservation(pm);
        const bool m_yields = (pm_committed && !m_committed) ||
            (pm_committed == m_committed &&
             (m.entry.priority < pm->entry.priority ||
              (m.entry.priority == pm->entry.priority && m.entry.name > pm->entry.name)));
        if (m_yields) {
            if (who) *who = p;
            return true;
        }
    }
    return false;
}

bool Fleet::choose_cards(Model& m, const Config& cfg, std::vector<int>* out, std::string* why) {
    const int tp = std::max(cfg.tp, 1);
    const std::vector<int>& may = cards_of(m);
    if (tp > (int)may.size()) {
        *why = "tp " + std::to_string(tp) + " needs " + std::to_string(tp) + " cards; " +
               std::to_string(may.size()) + " are available";
        return false;
    }
    /* An engine's TP ranks must all share one GPU family: partition candidate cards by family
     * (gfx1200 + gfx1201 count as one) and consider only groups with at least `tp` cards. */
    std::vector<std::vector<int>> groups = group_by_arch(may);
    groups.erase(std::remove_if(groups.begin(), groups.end(),
                                [tp](const std::vector<int>& g) { return (int)g.size() < tp; }),
                 groups.end());
    if (groups.empty()) {
        *why = "tp " + std::to_string(tp) + " needs " + std::to_string(tp) +
               " cards of one GPU family; no available family has enough";
        return false;
    }
    if (!use_broker()) {
        out->assign(groups.front().begin(), groups.front().begin() + tp);
        return true;
    }
    /* The room plan and the fallback below see only cards of one GPU family within what this
     * model may use, so a model is never planned onto another card or split across families. */
    const std::vector<CardRoom> all_rooms = rooms();
    const int64_t guess = first_guess(m.claim, cfg);
    std::vector<Resident> res = residents(&m);
    keep_partners(m, &res);
    const std::vector<size_t> forced = exclusive_victims(m);

    bool have_plan = false;
    RoomPlan best_plan;
    int best_prefer_hits = -1;
    for (const std::vector<int>& grp : groups) {
        std::vector<CardRoom> open;
        for (const CardRoom& c : all_rooms)
            if (std::find(grp.begin(), grp.end(), c.card) != grp.end()) open.push_back(c);
        if ((int)open.size() < tp) continue;
        int64_t grp_guess = guess;
        if (m.claim == 0) {
            if (const int64_t smallest = smallest_card(grp); smallest != INT64_MAX)
                grp_guess = std::min(grp_guess, smallest / 10 * 9);
        }
        RoomPlan plan;
        std::string w;
        if (!plan_room(open, res, tp, grp_guess, m.entry.priority, forced, m.last_cards, nullptr,
                       &plan, &w))
            continue;
        int hits = 0;
        for (int c : plan.cards)
            if (std::find(m.last_cards.begin(), m.last_cards.end(), c) != m.last_cards.end())
                ++hits;
        if (!have_plan || plan.displaced < best_plan.displaced ||
            (plan.displaced == best_plan.displaced &&
             (hits > best_prefer_hits ||
              (hits == best_prefer_hits && plan.cards < best_plan.cards)))) {
            have_plan = true;
            best_plan = std::move(plan);
            best_prefer_hits = hits;
        }
    }
    if (have_plan) {
        *out = best_plan.cards;
        return true;
    }

    /* Fallback when plan_room could not fit any group: pick the homogeneous group whose `tp`
     * roomiest cards have the largest bottleneck room. */
    bool have_fallback = false;
    int64_t best_bottleneck = INT64_MIN;
    std::vector<int> best_cards;
    for (const std::vector<int>& grp : groups) {
        std::vector<std::pair<int64_t, int>> by;
        for (const CardRoom& c : all_rooms) {
            if (std::find(grp.begin(), grp.end(), c.card) == grp.end()) continue;
            int64_t room = c.free;
            for (const Resident& r : res)
                if (!r.pin && !r.keep && r.priority <= m.entry.priority) room += r.gives(c.card);
            by.push_back({ -room, c.card });
        }
        if ((int)by.size() < tp) continue;
        std::sort(by.begin(), by.end());
        const int64_t bottleneck = -by[(size_t)(tp - 1)].first;
        std::vector<int> cand;
        cand.reserve((size_t)tp);
        for (int i = 0; i < tp; ++i) cand.push_back(by[(size_t)i].second);
        std::sort(cand.begin(), cand.end());
        if (!have_fallback || bottleneck > best_bottleneck ||
            (bottleneck == best_bottleneck && cand < best_cards)) {
            have_fallback = true;
            best_bottleneck = bottleneck;
            best_cards = std::move(cand);
        }
    }
    if (!have_fallback) {
        *why = "no homogeneous card group has " + std::to_string(tp) + " cards";
        return false;
    }
    *out = std::move(best_cards);
    return true;
}

/* Memory a cache or an expert slab may grow into: what the card has free past the headroom, the
 * loads in flight and a margin for what engines allocate on first use. Nothing while a model
 * loads, comes back or waits for room. */
int64_t Fleet::flex_room(const std::vector<int>& cards) {
    if (loads_in_flight_.load(std::memory_order_acquire) > 0) return 0;
    {
        std::lock_guard<std::mutex> lk(mu_);
        for (auto& m : models_)
            if (m->waiting.load(std::memory_order_acquire)) return 0;
    }
    int64_t room = INT64_MAX;
    for (int c : cards)
        room = std::min(room, free_on(c) - (headroom_on(c) + 512 * kMiB) - pending_on(c));
    return room == INT64_MAX ? 0 : std::max<int64_t>(room, 0);
}

bool Fleet::flex_grow(const std::vector<int>& cards, int64_t bytes) {
    std::lock_guard<std::mutex> lk(flex_mu_);
    if (bytes <= 0) return false;
    int64_t room = flex_room(cards);
    if (room < bytes) return false;
    for (int c : cards) {
        const auto it = flex_pending_.find(c);
        if (it != flex_pending_.end()) {
            const int64_t avail = free_on(c) - (headroom_on(c) + 512 * kMiB) - pending_on(c) - it->second;
            if (avail < bytes) return false;
        }
    }
    for (int c : cards) flex_pending_[c] += bytes;
    flex_landing_.fetch_add(1, std::memory_order_acq_rel);
    return true;
}

void Fleet::flex_done() {
    if (flex_landing_.fetch_sub(1, std::memory_order_acq_rel) == 1) {
        std::lock_guard<std::mutex> lk(flex_mu_);
        if (flex_landing_.load(std::memory_order_acquire) == 0) flex_pending_.clear();
    }
}

/* A load or restore, its in-flight count raised (flex_room refuses from then on): growth granted
 * before that is still being backed, and the free memory the room plan reads does not show it yet.
 * The lock orders this after any grant under way; a grant after it sees the count and refuses. */
void Fleet::settle_flex() {
    { std::lock_guard<std::mutex> lk(flex_mu_); }
    const auto t0 = std::chrono::steady_clock::now();
    while (flex_landing_.load(std::memory_order_acquire) > 0 && secs_since(t0) < 2.0)
        std::this_thread::sleep_for(std::chrono::milliseconds(1));
}

/* ------------------------------------------------------------------ room */

void Fleet::wait_pages(const std::map<int, int64_t>& before, const std::map<int, int64_t>& expect) {
    /* The driver returns a freed buffer's pages once its fences have signalled, on a worker of
     * its own, so the card's free figure trails the frees by up to a second or so. The next
     * decision reads that figure, so wait for nine tenths of what each card gave (at most two
     * seconds). Only cards that gave a paging chunk or more are waited on: another model's
     * allocation lowers the free figure of a card this one gave nothing on, and that never comes
     * back, and the few MiB a fully parked model still held (16 MiB of Hunyuan3D-2's 5 GiB) are
     * within what the others move the figure by, so waiting for them ran out the two seconds. */
    constexpr int64_t kWorthWaiting = (int64_t)64 << 20;
    const auto t0 = std::chrono::steady_clock::now();
    for (;;) {
        bool back = true;
        for (auto& [c, e] : expect) {
            const auto it = before.find(c);
            if (e >= kWorthWaiting && it != before.end() && free_on(c) < it->second + e * 9 / 10)
                back = false;
        }
        if (back || secs_since(t0) > 2.0) return;
        std::this_thread::sleep_for(std::chrono::milliseconds(5));
    }
}

/* The spare device memory the backend kept from parks on `cards` (it counts as free) back to the
 * driver, and the free figure waited for as after a park. Before a fresh load, whose runtime
 * allocates outside the elastic calls, and after a page-in, which took what it could use. */
void Fleet::trim_spares(const std::vector<int>& cards) {
    std::map<int, int64_t> before, gave;
    for (int c : cards) {
        const int64_t f = free_on(c);
        const int64_t g = dev_vmem_trim(c);
        if (g > 0) { before[c] = f - g; gave[c] = g; }
    }
    if (!gave.empty()) wait_pages(before, gave);
}

/* Card `c` holds the fleet's queue reserve again, as far as its free room goes; under room_mu_.
 * Before a load, whose room is made and not yet taken, and at the start. */
void Fleet::reopen_queues(const std::vector<int>& cards) {
    if (fc_.models.size() < 2) return;
    for (int c : cards) {
        int open = 0, idle = 0;
        dev_stream_counts(c, &open, &idle);
        int more = std::min(queue_reserve_ - idle, kMaxQueuesAhead - open);
        more = (int)std::min<int64_t>(more, room_on(c) / kQueueBytes);
        if (more <= 0) continue;
        const int n = open_queues(c, more, idle);
        if (n > 0)
            RAD_INFO("fleet: card %d: %d queue(s) opened ahead of its next streams (%d open now)",
                     c, n, open + n);
    }
}

/* Whether an op of a model's can put work on a card it is not already on. Only a load or a
 * restore chooses cards, and while either is in flight the cards it chose are not yet known, so
 * both answer for every card. A park, an unload, a yield, a fill or a promote works on the cards
 * the model already holds. */
bool Fleet::op_may_place(int op) {
    return op == kLoad || op == kRestore;
}

/* Whether a queue of card `c` may be destroyed now, model `but` (null: no model) aside: which is
 * what the two queue trims ask, and nothing else. Under room_mu_, which a load or a return needs
 * before it takes room.
 *
 * Deliberately narrow: an op on another card (a park, unload, yield or fill elsewhere) must not
 * hold this card's kept queues closed, or a full-card claim loses its queue reserve. A parked
 * model does not answer either: it holds no streams, and no trim goes below kKeepQueues, which is
 * more than its restore's streams take.
 *
 * What does answer for the card: a model in bring-up, which opens its streams there now; a load or
 * a restore in flight, whose cards are not yet known; and a resident engine with a rank there. The
 * device answers for the rest - a_stream_trim destroys nothing while any queue of the card holds a
 * packet (core/device/aql.cpp). */
bool Fleet::card_quiet(int c, const Model* but) {
    std::lock_guard<std::mutex> lk(mu_);
    for (const auto& o : models_) {
        if (o.get() == but) continue;
        if (o->starting.load()) return false;
        const bool near = o->cards.empty() ||
                          std::find(o->cards.begin(), o->cards.end(), c) != o->cards.end();
        if (const int op = o->op.load(); op != kIdle && (op_may_place(op) || near)) return false;
        if (o->engine && !o->parked && near) return false;
    }
    return true;
}

/* True when no model other than `but` holds an engine (resident or parked) or an in-flight op on
 * card `c`: releasing VRAM spares and closing all kept queues lets the card runtime-suspend. */
bool Fleet::card_empty(int c, const Model* but) const {
    std::lock_guard<std::mutex> lk(mu_);
    for (const auto& o : models_) {
        if (o.get() == but) continue;
        if (o->starting.load()) return false;
        const bool near = o->cards.empty() ||
                          std::find(o->cards.begin(), o->cards.end(), c) != o->cards.end();
        if (const int op = o->op.load(); op != kIdle && (op_may_place(op) || near)) return false;
        if (o->engine && near) return false;
    }
    return true;
}

/* The last thing `m` can be given on the cards it is short on: their kept queues, closed down to
 * kKeepQueues; the number closed. MiniMax-H3 takes 29.2 GiB of a 31.9 GiB card and its plugin
 * 1.4 GiB more, so with eight kept queues on the card and what earlier models left behind there
 * it was refused although every other model had unloaded for it. Closing a queue beside a busy
 * one can reset the card (core/device/aql.cpp, g_spare), so only where `m` is the one model that
 * could launch there, and it is stopped at its grant; the device refuses while any queue of the
 * card holds a packet. The next load opens them again (reopen_queues). */
int Fleet::close_idle_queues(const Model& m, const std::map<int, int64_t>& need) {
    std::lock_guard<std::recursive_mutex> room(room_mu_);
    int n = 0;
    std::vector<int> closed;
    for (auto& [c, bytes] : need) {
        if (room_on(c) >= bytes || !card_quiet(c, &m)) continue;
        int k = dev_stream_trim(c, queue_keep_);
        if (room_on(c) < bytes && card_empty(c, &m))
            k += dev_stream_trim(c, 0);
        if (k > 0) {
            n += k;
            closed.push_back(c);
        }
    }
    if (n > 0)
        RAD_INFO("model %s: %d kept queue(s) closed on card(s) %s for the room they held (%s)",
                 m.entry.name.c_str(), n, cards_str(closed).c_str(),
                 humanb((int64_t)n * kQueueBytes).c_str());
    return n;
}

/* Card `c`'s kept queues, closed down to `keep` while nothing can launch on it; the number
 * closed, over `cards`. `m` is the model that just left (it answers for nothing on them). */
int Fleet::trim_quiet_queues(Model& m, const std::vector<int>& cards, int keep, const char* why) {
    std::lock_guard<std::recursive_mutex> room(room_mu_);
    int n = 0;
    std::vector<int> closed;
    for (int c : cards)
        if (card_quiet(c, &m)) {
            const int k = dev_stream_trim(c, keep);
            if (k > 0) {
                n += k;
                closed.push_back(c);
            }
        }
    if (n > 0)
        RAD_INFO("model %s: %s, %d kept queue(s) closed on card(s) %s (%s of the cards left free, "
                 "%d kept for the next streams)",
                 m.entry.name.c_str(), why, n, cards_str(closed).c_str(),
                 humanb((int64_t)n * kQueueBytes).c_str(), keep);
    return n;
}

void Fleet::refresh_out(Model& m) {
    std::map<int, int64_t> out = m.engine ? dev_page_out_bytes(m.engine->owner()) : std::map<int, int64_t>{};
    std::lock_guard<std::mutex> lk(mu_);
    m.out = out;
}

/* Two passes. The experts' flex of any model goes first, whatever its priority: it grew into
 * memory nobody held, and giving it back is an address change for each unit (§6.7). Then the
 * caches' flex of models of no higher priority, as §6.4 orders it. */
void Fleet::reclaim_flex(const Model& m, const std::map<int, int64_t>& need) {
    auto short_by = [&] {
        int64_t sh = 0;
        for (auto& [c, n] : need) sh = std::max(sh, n - room_on(c));
        return sh;
    };
    int64_t sh = short_by();
    for (int pass = 0; pass < 2 && sh > 0; ++pass) {
        const bool experts = pass == 0;
        struct Cand { Model* m; int priority; int leases; };
        std::vector<Cand> c;
        for (auto& mp : models_) {
            Model& o = *mp;
            if (&o == &m || o.op.load() != kIdle || !o.engine || o.parked || !o.resident) continue;
            if (experts ? o.engine->expert_flex_bytes() <= 0
                        : o.entry.priority > m.entry.priority || o.engine->flex_bytes() <= 0)
                continue;
            if (touches(o.cards, need))
                c.push_back(Cand{ &o, o.entry.priority, (int)front_.activity(o.entry.name).leases });
        }
        std::sort(c.begin(), c.end(), [](const Cand& a, const Cand& b) {
            if (a.priority != b.priority) return a.priority < b.priority;
            return a.leases < b.leases;
        });
        for (const Cand& item : c) {
            Model* o = item.m;
            if (sh <= 0) break;
            const bool preempt = !experts && o->entry.priority < m.entry.priority;
            const int64_t got = o->engine->flex_release(sh, preempt, 10000, /*kv=*/!experts);
            if (got < 0) {
                RAD_WARN("model %s: flex recall failed; no released memory is credited: %s",
                         o->entry.name.c_str(), rad_strerror((int)got));
                continue;
            }
            if (got > 0) {
                RAD_INFO("model %s: gave back %s of its %s flex for %s", o->entry.name.c_str(),
                         humanb(got).c_str(), experts ? "experts'" : "cache's", m.entry.name.c_str());
                for (int i = 0; i < 100 && short_by() > sh - got * 9 / 10; ++i)
                    std::this_thread::sleep_for(std::chrono::milliseconds(10));
            }
            sh = short_by();
        }
    }
}

/* `need` bytes free on each card of the map for `m`: flex first, then the policy's models leave,
 * each only as much as is still missing (docs/MULTIMODEL.md §7: partial parking). */
int Fleet::make_room(Model& m, const std::map<int, int64_t>& need, std::string* why) {
    std::lock_guard<std::recursive_mutex> room(room_mu_);
    reclaim_flex(m, need);
    std::vector<int> cards;
    int64_t worst = 0;
    for (auto& [c, n] : need) { cards.push_back(c); worst = std::max(worst, n); }
    auto shortfall = [&] {
        std::map<int, int64_t> sh;
        for (const CardRoom& r : rooms())
            if (need.count(r.card)) {
                const int64_t s = need.at(r.card) - r.free;
                if (s > 0) sh[r.card] = s;
            }
        return sh;
    };
    /* If an exclusive partner is currently loading or restoring, wait for it rather than racing
     * both onto the cards simultaneously. */
    std::string partner;
    if (exclusive_partner_yields(m, &partner)) {
        *why = "exclusive partner '" + partner + "' is currently loading";
        return RAD_E_NOMEM;
    }
    std::vector<size_t> forced = exclusive_victims(m);
    /* A warm load (§8.6) displaces only other warm models: a model a request has used stays. */
    const bool warm = m.warm.load();
    if (warm)
        for (size_t v : forced)
            if (!models_[v]->warm.load()) {
                *why = models_[v]->entry.name + " is in use and shares an exclusive group with it";
                return RAD_E_NOMEM;
            }
    bool emptying = false;
    for (int attempt = 0; attempt < 6; ++attempt) {
        std::map<int, int64_t> sh = shortfall();
        if (sh.empty() && forced.empty()) return RAD_OK;
        std::vector<Resident> res = residents(&m);
        keep_partners(m, &res);
        if (warm)
            for (Resident& r : res)
                for (size_t id : unit_ids(r))
                    if (!models_[id]->warm.load()) r.keep = true;
        RoomPlan plan;
        std::string w;
        if (!plan_room(rooms(), res, (int)cards.size(), worst, m.entry.priority, forced, {}, &cards,
                       &plan, &w, &need)) {
            std::string staying;
            for (const Resident& r : res) {
                const auto ids = unit_ids(r);
                const bool is_forced = std::any_of(ids.begin(), ids.end(), [&](size_t id) {
                    return std::find(forced.begin(), forced.end(), id) != forced.end();
                });
                if ((touches(r.cards, need) || is_forced) &&
                    (r.pin || r.keep || r.priority > m.entry.priority))
                    staying += (staying.empty() ? "" : ", ") + models_[r.id]->entry.name;
            }
            *why = "it needs " + std::to_string((worst + kMiB - 1) / kMiB) + " MiB on card(s) " +
                   cards_str(cards) + " and that much cannot be made free there" +
                   (staying.empty() ? std::string() : "; staying: " + staying);
            /* By the ledger the models that may leave do not hold enough. A model also holds
             * memory the ledger does not give it back for (what a park leaves of it on the card,
             * its plugin's own buffers), which comes free only when it unloads: a model that
             * needs nearly all of its cards, MiniMax-H3's 29.2 GiB of 31.9, was refused beside
             * ten parked models that held under a GiB each. With nothing staying, every model on
             * these cards parks and the last resort below unloads them before the demand fails.
             * For a warm load nothing stays only when every model here is itself warm (the rest
             * are kept above), so it takes the same step over them. */
            bool other_reserved = false;
            {
                std::lock_guard<std::mutex> lk(mu_);
                for (const Reservation& r : reserved_)
                    if (r.m != &m && r.claim > 0 && (r.cards.empty() || touches(r.cards, need))) {
                        other_reserved = true;
                        break;
                    }
            }
            if (!staying.empty() || other_reserved || passing_on(m, need) == 2) return RAD_E_NOMEM;
            for (const Resident& r : res) {
                const auto ids = unit_ids(r);
                const bool must = std::any_of(ids.begin(), ids.end(), [&](size_t id) {
                    return std::find(forced.begin(), forced.end(), id) != forced.end();
                });
                const bool touches_unit = must || touches(r.cards, need);
                for (size_t id : ids) {
                    Model& victim = *models_[id];
                    int expect = kIdle;
                    if (!victim.op.compare_exchange_strong(expect, kEvict)) continue;
                    if (victim.engine && !victim.parked && touches_unit)
                        (void)take_from(victim, {}, "making room for " + m.entry.name);
                    victim.op.store(kIdle);
                }
            }
            emptying = true;
            break;
        }
        bool moved = false;
        std::vector<std::string> evicted_together;
        for (size_t v : plan.victims) {
            Model& victim = *models_[v];
            const bool must = std::find(forced.begin(), forced.end(), v) != forced.end();
            const bool partner_evicted =
                std::find(evicted_together.begin(), evicted_together.end(), victim.entry.name) !=
                evicted_together.end();
            sh = shortfall();
            if (sh.empty() && !must && !partner_evicted) break;
            /* What it gives: the shortfall on its cards, a little over so the next decision is not
             * a granule short; all of it when an exclusive group or together-group eviction sends it away. */
            std::map<int, int64_t> want;
            if (!must && !partner_evicted)
                for (int c : victim.cards)
                    if (sh.count(c)) want[c] = sh[c] + 256 * kMiB;
            int expect = kIdle;
            if (!victim.op.compare_exchange_strong(expect, kEvict)) continue;
            std::string why_evict = "making room for " + m.entry.name;
            if (must) {
                for (const Group& g : view().groups) {
                    if (g.kind != Group::Kind::Exclusive) continue;
                    const bool has_m = std::find(g.members.begin(), g.members.end(), m.entry.name) != g.members.end();
                    const bool has_v = std::find(g.members.begin(), g.members.end(), victim.entry.name) != g.members.end();
                    if (has_m && has_v) {
                        why_evict = "exclusive group '" + g.name + "' with " + m.entry.name;
                        break;
                    }
                }
            }
            const bool took = take_from(victim, want, why_evict);
            moved = took || moved;
            if (took) {
                for (const std::string& p : group_partners(victim.entry.name, Group::Kind::Together))
                    evicted_together.push_back(p);
            }
            victim.op.store(kIdle);
        }
        forced = exclusive_victims(m);
        if (!moved) break;   /* nobody could give more: the last resort below */
    }
    /* Last resort: parked models on these cards unload (what stays of them on the card is all that
     * is left to free), longest parked first. Never unload pinned models or together: partners. */
    const auto together = group_partners(m.entry.name, Group::Kind::Together);
    std::vector<Model*> parked;
    for (auto& mp : models_) {
        Model& o = *mp;
        if (&o == &m || o.op.load() != kIdle || !o.engine || !o.parked ||
            o.entry.priority > m.entry.priority || o.pinned.load(std::memory_order_acquire) ||
            std::find(together.begin(), together.end(), o.entry.name) != together.end())
            continue;
        if (touches(o.cards, need)) parked.push_back(&o);
    }
    /* A warm load unloads only parked models the warm-up brought in and no request has named:
     * one loaded later in the file, parked in part to make room for this one, would otherwise
     * leave the first model of the file cold. */
    if (warm)
        parked.erase(std::remove_if(parked.begin(), parked.end(),
                                    [](Model* o) { return !o->warm.load(); }),
                     parked.end());
    std::sort(parked.begin(), parked.end(), [](Model* a, Model* b) { return a->parked_ns < b->parked_ns; });
    /* Only if what they still hold closes the gap: unloading them for less loses their copies
     * and frees nothing that matters (another model's room is what is missing). When the cards
     * are being emptied the ledger has already said it cannot tell. */
    if (!emptying) {
        const std::map<int, int64_t> sh = shortfall();
        for (auto& [c, n] : sh) {
            int64_t gives = 0;
            for (Model* o : parked) {
                if (std::find(o->cards.begin(), o->cards.end(), c) == o->cards.end()) continue;
                const auto it = o->out.find(c);
                gives += std::max<int64_t>(o->charge - (it == o->out.end() ? 0 : it->second), 0);
            }
            if (gives < n) parked.clear();
        }
    }
    for (Model* o : parked) {
        if (shortfall().empty()) break;
        int expect = kIdle;
        if (!o->op.compare_exchange_strong(expect, kUnload)) continue;
        unload(*o, 0, "making room for " + m.entry.name);
        o->op.store(kIdle);
    }
    forced = exclusive_victims(m);
    if (shortfall().empty() && forced.empty()) return RAD_OK;
    *why = !forced.empty()
        ? "an exclusive group partner of " + m.entry.name + " could not be evicted"
        : "the models that may leave did not free enough on card(s) " + cards_str(cards);
    return RAD_E_NOMEM;
}

bool Fleet::in_quantum(const Model& m, const server::Front::Activity& a, uint64_t now) const {
    if (m.parked || !m.resident || !m.engine || m.pinned.load(std::memory_order_acquire)) return false;
    /* A job with no open request (a video) cannot be parked mid-way, and unloading throws away
     * what it has done, minutes of work: the model stays until the job ends. */
    if (m.engine->background_jobs() > 0) return true;
    if (a.leases <= 0 && a.waiting <= 0) return false;
    const double back = m.restore_s > 0 ? m.restore_s : (m.load_s > 0 ? m.load_s : 5.0);
    const double q = std::min(30.0, std::max(5.0, 4.0 * back));
    return now > m.on_ns && (double)(now - m.on_ns) * 1e-9 < q;
}

bool Fleet::swap_held(const Model& m, const server::Front::Activity& a, const Model* waiter, uint64_t now) const {
    if (in_quantum(m, a, now)) return true;
    if (fc_.swap_hold_ms <= 0 || !waiter || m.parked || !m.resident || !m.engine ||
        m.pinned.load(std::memory_order_acquire))
        return false;
    if (a.leases <= 0 && a.waiting <= 0) return false;
    /* `since == 0` occurs during card selection (choose_cards) before a load wait begins;
     * `since > now` handles a clock started after `now` was captured. */
    const uint64_t since = waiter->wait_since_ns.load(std::memory_order_relaxed);
    return since == 0 || since > now || (now - since) / 1000000ull < (uint64_t)fc_.swap_hold_ms;
}

int Fleet::passing_on(const Model& m, const std::map<int, int64_t>& need) {
    /* The exclusive partner it gives way to is passing: it waits for that load to be in, however
     * long, rather than start beside it. A partner's load that gives way to it waits for it and is
     * not. Once it starts, its grant waits as before. */
    if (!m.starting.load() && exclusive_partner_yields(m)) return 2;
    const uint64_t now = rad_mono_ns();
    std::vector<server::Front::Activity> act(models_.size());
    for (size_t i = 0; i < models_.size(); ++i) act[i] = front_.activity(models_[i]->entry.name);
    std::lock_guard<std::mutex> lk(mu_);
    /* A model with no cards yet is loading and may land on any. */
    auto near = [&](const std::vector<int>& cards) {
        return cards.empty() || touches(cards, need);
    };
    const std::vector<std::string> excl = group_partners(m.entry.name, Group::Kind::Exclusive);
    bool waiters = false;
    for (auto& o : models_) {
        if (o.get() == &m || o->op.load() == kIdle || o->starting.load() || !near(o->cards)) continue;
        if (o->op.load() == kLoad &&
            std::find(excl.begin(), excl.end(), o->entry.name) != excl.end())
            continue;
        if (o->waiting.load() || o->waiting_host.load()) waiters = true;
        else return 2;
    }
    for (size_t i = 0; i < models_.size(); ++i)
        if (models_[i].get() != &m && near(models_[i]->cards) && swap_held(*models_[i], act[i], &m, now))
            return 2;
    for (const Reservation& r : reserved_)
        if (r.m != &m && r.claim > 0 && !r.m->starting.load() && near(r.cards)) return 2;
    return waiters ? 1 : 0;
}

int Fleet::make_room_waiting(Model& m, const std::map<int, int64_t>& need, std::string* why,
                             const std::function<void()>& commit, int64_t max_ms,
                             const std::function<bool()>& fallback) {
    const auto t0 = std::chrono::steady_clock::now();
    const auto until = t0 + std::chrono::milliseconds(
        max_ms >= 0 ? std::min<int64_t>(max_ms, fc_.load_timeout_ms) : fc_.load_timeout_ms);
    auto still_since = t0;
    bool said = false, closed_queues = false;
    const Raised flag(m.waiting);
    const WaitClock wait_clock(m.wait_since_ns);
    /* The cards' free figures at the last look. Memory a model gave back is counted free only as
     * the driver's wipe reaches it, some GiB a second: after the tens of GiB a large model's
     * room takes (every other model unloaded for MiniMax-H3) the figure rises for longer than
     * the three seconds below, and a demand that gave up then was refused room that was on its
     * way. A figure still rising is something passing. */
    std::map<int, int64_t> free_was;
    for (auto& [c, n] : need) free_was[c] = free_on(c);
    for (;;) {
        if (stop_here(m)) {
            *why = "its load was cancelled";
            return RAD_E_NOMEM;
        }
        int rc;
        {
            std::lock_guard<std::recursive_mutex> room(room_mu_);
            rc = make_room(m, need, why);
            if (rc >= 0 && commit) commit();
            else if (rc < 0 && fallback && fallback()) rc = RAD_OK;
        }
        if (rc >= 0 || g_stop.load() || std::chrono::steady_clock::now() > until) return rc;
        for (auto& [c, was] : free_was) {
            const int64_t f = free_on(c);
            if (f > was + 16 * kMiB) still_since = std::chrono::steady_clock::now();
            was = f;
        }
        /* Nothing passing there: the residents cannot give it room. The fleet changes from one
         * moment to the next under load (a request ends, a quantum runs out), so that has to hold
         * for a few seconds before the demand fails. Only other models waiting for room: they may
         * be waiting on this one, and one of them gets room as the others' work ends, so that is
         * given a while to sort itself out, not the whole timeout. */
        const int p = passing_on(m, need);
        const auto now = std::chrono::steady_clock::now();
        if (p != 0) still_since = now;
        /* Nothing passing and the figures still for half a second: the kept queues of the cards
         * it has to itself go, once, before the wait for others that are not there. */
        if (!closed_queues && p == 0 && now - still_since > std::chrono::milliseconds(500) &&
            close_idle_queues(m, need) > 0) {
            closed_queues = true;
            still_since = now;
            continue;
        }
        if ((p == 0 && now - still_since > std::chrono::seconds(3)) ||
            (p == 1 && now - t0 > std::chrono::seconds(20)))
            return rc;
        if (!said) {
            std::vector<int> cards;
            for (auto& [c, n] : need) cards.push_back(c);
            RAD_INFO("model %s: waiting for room on card(s) %s while other models come and go (%s)",
                     m.entry.name.c_str(), cards_str(cards).c_str(), why->c_str());
            said = true;
        }
        std::this_thread::sleep_for(std::chrono::milliseconds(50));
    }
}

/* `victim` gives `want` (empty: all of it) by parking that much where it can, else by unloading. */
bool Fleet::take_from(Model& victim, const std::map<int, int64_t>& want, const std::string& why) {
    const int r = victim.entry.park.ram != ParkSpec::Ram::Never ? park(victim, want, why) : -1;
    if (r > 0) return true;
    /* Short: what is left of it on the card is not pageable; make_room unloads a parked model
     * only as the last resort, so it keeps its copy. */
    if (r == 0) return false;
    return unload(victim, fc_.drain_timeout_ms, why);
}

int Fleet::park(Model& m, const std::map<int, int64_t>& want, const std::string& why) {
    std::lock_guard<std::recursive_mutex> room(room_mu_);
    if (!m.engine) return -1;
    join_spill(m);
    int64_t dev_b = 0, host_b = 0;
    dev_page_stats(m.engine->owner(), &dev_b, &host_b);
    int64_t asked = 0;
    for (auto& [c, n] : want) asked += n;
    if (want.empty()) asked = dev_b;
    /* The copies this park makes: what it takes past the chunks that need none (dropped ones,
     * sealed ones already copied). Host room for them, kept copies of others going first; past the
     * budget they go to the disk tier, and without one the park stops where host memory does. */
    const int64_t uncopied = dev_page_uncopied(m.engine->owner());
    const int64_t copy = std::min(uncopied, std::max<int64_t>(asked - (dev_b - uncopied), 0));
    /* Room for the copy from what costs nothing to give (kept copies, snapshot stores, parked
     * copies with another copy), never from other parked models: unloading them for it took every
     * parked model off the host for one model's few GiB, and that model unloaded all the same
     * when the room was still short. */
    (void)make_host_room(copy, &m, false, false, false, 0, /*evict=*/false);
    const int64_t to_disk = std::max<int64_t>(copy - host_room(), 0);
    /* Writing to disk costs the load waiting on this room now, and reading it back costs the
     * model's own return; a model that loads from its container faster than the two together
     * unloads instead. */
    constexpr double kDiskWrite = 1.5e9, kDiskRead = 6.5e9;
    if (to_disk > 0 &&
        (fc_.disk_tier.empty() ||
         (double)to_disk / kDiskWrite + (double)to_disk / kDiskRead > std::max(m.load_s, 1.0))) {
        RAD_INFO("model %s: parking would write %s to disk and read it back, longer than its %.1f s "
                 "load; it unloads", m.entry.name.c_str(), humanb(to_disk).c_str(), m.load_s);
        return -1;
    }
    /* Its way back, from measured times: its last page-in and this park's disk writes, against its
     * load. Waits for room or for requests to drain are not counted: a load waits for those as
     * well. A park of under a quarter of it goes ahead regardless, since so small a part is
     * mostly unmapped against copies it has already. */
    const double trip = m.trip_s + (double)to_disk / kDiskWrite;
    int64_t whole = 0;
    for (int c : m.cards) whole += m.charge_on(c);
    if (trip > 1.2 * m.load_s && m.load_s > 0 && (want.empty() || asked * 4 >= whole)) {
        RAD_INFO("model %s: its return would take %.1f s (its last page-in and what this park "
                 "writes), its load %.1f s; it unloads", m.entry.name.c_str(), trip, m.load_s);
        return -1;
    }
    const auto t0 = std::chrono::steady_clock::now();
    std::map<int, int64_t> before;
    for (int c : m.cards) before[c] = free_on(c);
    PageOut req;
    req.want = want;
    req.host_budget = host_room();
    req.dir = fc_.disk_tier;
    PageResult got;
    std::string w;
    if (const int rc = m.engine->park(fc_.drain_timeout_ms, req, &got, &w); rc < 0) {
        RAD_WARN("model %s: could not park (%s)", m.entry.name.c_str(), w.c_str());
        return -1;
    }
    const auto t_freed = std::chrono::steady_clock::now();
    wait_pages(before, got.freed);
    const double settle_s = secs_since(t_freed);
    refresh_out(m);
    /* Short: some card freed more than 512 MiB less than it was asked for. make_room's asks carry
     * 256 MiB of slack, so a card short by up to as much again still counts as done. */
    bool short_of = false;
    for (auto& [c, n] : want) {
        const auto it = got.freed.find(c);
        if ((it == got.freed.end() ? 0 : it->second) + 512 * kMiB < n) short_of = true;
    }
    const bool was = m.parked;
    {
        std::lock_guard<std::mutex> lk(mu_);
        m.parked = true;
        m.resident = false;
        m.park_s = secs_since(t0);
        m.parked_ns = rad_mono_ns();
        ++m.parks;
        if (!was) { m.filled = 0; m.fill_s = 0; }
    }
    front_.set_parked(m.entry.name, true);
    int64_t out_total = 0;
    for (auto& [c, n] : m.out) out_total += n;
    RAD_INFO("model %s: %s in %.2f s (%s): %s off its cards; this time %s dropped, %s against "
             "earlier copies, %s against its container, %s copied to host memory, %s to disk "
             "(rest %.2f s, slab %.2f s, page-out %.2f s, the cards' free figure %.2f s); the fleet "
             "pins %s of %s",
             m.entry.name.c_str(), was ? "parked further" : want.empty() ? "parked" : "parked in part",
             m.park_s, why.c_str(), humanb(out_total).c_str(), humanb(got.dropped).c_str(),
             humanb(got.reused).c_str(), humanb(got.file).c_str(), humanb(got.host).c_str(),
             humanb(got.disk).c_str(),
             got.quiet_s, got.slab_s, got.out_s, settle_s, humanb(host_held()).c_str(),
             humanb(host_budget_).c_str());
    /* Its queues go with it: a parked model holds none, and the card is empty of work, which is
     * the one moment a queue may be destroyed without risk. Four are left for its restore's own
     * streams (two a rank, a third where it runs a second lane). */
    (void)trim_quiet_queues(m, m.cards, queue_keep_, "parked");
    if (got.host > 0) start_spill(m);
    return short_of ? 0 : 1;
}

bool Fleet::unload(Model& m, int64_t drain_ms, const std::string& why) {
    std::lock_guard<std::recursive_mutex> room(room_mu_);
    join_spill(m);
    if (!m.engine) return true;
    if (m.engine->memory_fence_status() < 0 && !m.engine->stopping() &&
        m.engine->retry_memory_fence() < 0) {
        RAD_ERR("model %s: unload refused: a failed device fence still protects its memory",
                m.entry.name.c_str());
        return false;
    }
    const auto t0 = std::chrono::steady_clock::now();
    RAD_INFO("model %s: unloading: %s", m.entry.name.c_str(), why.c_str());
    std::map<int, int64_t> before;
    for (int c : m.cards) before[c] = free_on(c);
    /* What the engine holds on each card is at most its charge less what a park took off, and
     * at most what it has backed: a cache that grows (flex) holds less than its claim, and waiting
     * for the claim to come back ran out the two seconds wait_pages allows on every such unload. */
    std::map<int, int64_t> expect;
    const int owner = m.engine->owner();
    for (int c : m.cards) {
        const auto it = m.out.find(c);
        const int64_t out = m.parked && it != m.out.end() ? it->second : 0;
        expect[c] = std::min(std::max<int64_t>(m.charge_on(c) - out, 0), dev_owner_bytes(owner, c));
    }
    m.engine->request_stop(drain_ms);
    if (m.serve.joinable()) m.serve.join();
    if (m.engine->prepare_unload() < 0) {
        /* All producers are joined, but the device can still read the allocations. Keeping
         * this process serving other engines would conceal a terminal device failure. */
        front_.fail(m.entry.name, "device streams did not drain during unload", "load_failed", 15000);
        fatal("model %s: refusing unsafe unload after producer shutdown; exiting for restart",
              m.entry.name.c_str());
    }
    std::shared_ptr<Engine> gone;
    {
        std::lock_guard<std::mutex> lk(mu_);
        gone = std::move(m.engine);
    }
    gone.reset();
    front_.detach(m.entry.name, 0);
    front_.set_parked(m.entry.name, false);
    wait_pages(before, expect);
    const std::vector<int> was_on = m.cards;
    bool any_engine = false;
    {
        std::lock_guard<std::mutex> lk(mu_);
        m.resident = false;
        m.parked = false;
        m.out.clear();
        m.cards.clear();
        ++m.unloads;
        for (const auto& o : models_)
            if (o->engine) { any_engine = true; break; }
    }
    trim_host_caches(/*drop_pinned_pools=*/!any_engine);
    if (!any_engine) {
        /* Nothing should be left on the cards now but caches the trims just took back. What a
         * dead owner still holds is leaked — say so, attributed, once the settle grace passes;
         * the same figures ride /admin/fleet's orphaned_device_bytes. */
        const std::map<int, int64_t> orphans = dev_orphan_bytes((int64_t)16 << 20);
        for (const auto& kv : orphans)
            RAD_WARN("fleet: owner %d is gone but still holds %s of device memory — leaked by an "
                     "unfinished teardown", kv.first, humanb(kv.second).c_str());
    }
    /* A card left completely empty of engines gives back its cached VRAM spares and closes every
     * kept queue so the driver can runtime-suspend (BACO) while idle. Cards with a parked engine
     * keep `queue_keep_` queues for its restore. */
    std::vector<int> empty_cards, parked_cards;
    for (int c : was_on) {
        if (card_empty(c, &m)) empty_cards.push_back(c);
        else parked_cards.push_back(c);
    }
    if (!empty_cards.empty()) {
        trim_spares(empty_cards);
        (void)trim_quiet_queues(m, empty_cards, 0, "unloaded");
    }
    if (!parked_cards.empty())
        (void)trim_quiet_queues(m, parked_cards, queue_keep_, "unloaded");
    RAD_INFO("model %s: unloaded in %.2f s", m.entry.name.c_str(), secs_since(t0));
    return true;
}

void Fleet::join_spill(Model& m) {
    std::lock_guard<std::mutex> lk(m.spill_mu);
    if (!m.spill.joinable()) return;
    if (m.spill_abort) m.spill_abort->store(true);
    m.spill.join();
}

/* After a park whose copies went to host memory: they are written to the disk tier in the
 * background (paused while a model loads, since its container reads share the drive), so a later
 * squeeze on host memory lets them go instead of the model. */
void Fleet::start_spill(Model& m) {
    if (fc_.disk_tier.empty() || !m.engine) return;
    struct statvfs st {};
    if (statvfs(fc_.disk_tier.c_str(), &st) != 0) return;
    if ((int64_t)st.f_bavail * (int64_t)st.f_frsize < ((int64_t)24 << 30)) return;
    const int owner = m.engine->owner();
    const std::string dir = fc_.disk_tier, name = m.entry.name;
    std::atomic<int>* loading = &loads_in_flight_;
    std::lock_guard<std::mutex> lk(m.spill_mu);
    if (m.spill.joinable()) {
        if (m.spill_abort) m.spill_abort->store(true);
        m.spill.join();
    }
    m.new_spill_flags();
    m.spill = std::thread([owner, dir, name, loading, abort = m.spill_abort, done = m.spill_done,
                           end = m.spill_end] {
        const SetOnExit ended{ *end };
        const int64_t n = dev_page_spill(owner, dir, [loading, abort] {
            return abort->load() ? -1 : loading->load(std::memory_order_acquire) > 0 ? 1 : 0;
        });
        done->store(n >= 0);
        if (n < 0 && !abort->load())
            RAD_WARN("model %s: writing its parked copy to %s failed: %s", name.c_str(), dir.c_str(),
                     rad_dev_last_error());
    });
}

/* After a live restore, in the background: its rest moves onto the cards. */
void Fleet::start_promote(Model& m) {
    if (!m.engine) return;
    const int owner = m.engine->owner();
    const std::string name = m.entry.name;
    Engine* const eng = m.engine.get();   /* park and unload join this thread first */
    /* Weights read in place move on only into free memory, never into room another model is
     * owed; unbounded otherwise (the restore's room holds them). */
    std::function<int64_t()> cap = [] { return INT64_MAX; };
    {
        std::lock_guard<std::mutex> lk(mu_);
        if (m.in_place) cap = [this, cards = m.cards] { return free_room(cards); };
    }
    const bool capped = cap() != INT64_MAX;
    std::lock_guard<std::mutex> slk(m.spill_mu);
    if (m.spill.joinable()) {
        if (m.spill_abort) m.spill_abort->store(true);
        m.spill.join();
    }
    m.new_spill_flags();
    m.spill = std::thread([this, owner, name, eng, cap, capped, abort = m.spill_abort, done = m.spill_done,
                           end = m.spill_end] {
        const SetOnExit ended{ *end };
        /* A GiB at a time, each batch swapped in between two steps. One that finds no device
         * memory leaves the rest in host memory for now: the model serves on, slower, and the
         * next restore or a later pass moves it. */
        const auto t0 = std::chrono::steady_clock::now();
        int64_t moved = 0;
        int fails = 0;
        while (!abort->load()) {
            /* A capped pass runs under the room lock. A load or restore frees room and backs it
             * under that lock, and a restore holds no reservation: free memory read beside it is
             * the room it just made, and a pass there left it short of its own commit. While
             * another holds the lock the pass waits; a try, since park and unload join this
             * thread with the lock held. */
            std::unique_lock<std::recursive_mutex> held(room_mu_, std::defer_lock);
            if (capped && !held.try_lock()) {
                std::this_thread::sleep_for(std::chrono::milliseconds(20));
                continue;
            }
            /* A pass may take one 64 MiB chunk past what it is given. Cap each batch at 1 GiB
             * even when uncapped so park/unload join_spill() never waits behind a multi-second
             * promotion and live decode stays responsive. */
            constexpr int64_t kPromoteBatch = (int64_t)1 << 30;
            const int64_t room = cap();
            if (room < kPromoteChunk) break;
            const int64_t batch = room == INT64_MAX ? kPromoteBatch
                                                    : std::min(room - kPromoteChunk, kPromoteBatch);
            const int64_t n = dev_page_promote(owner, batch,
                                               [eng](const std::function<int()>& fn) { return eng->run_quiet(fn); });
            if (n == 0) break;
            if (n < 0) {
                if (++fails > 50) break;
                if (held.owns_lock()) held.unlock();
                std::this_thread::sleep_for(std::chrono::milliseconds(200));
                continue;
            }
            moved += n;
        }
        const int64_t rest = dev_page_live_bytes(owner);
        if (moved > 0 || !capped)
            RAD_INFO("model %s: %s moved onto its cards in %.1f s while it served%s", name.c_str(),
                     humanb(moved).c_str(), secs_since(t0),
                     rest > 0 ? (", " + humanb(rest) + " still read from host memory").c_str() : "");
        done->store(!abort->load());
    });
}

/* All the pinned host memory the process holds (§6.5): its allocations, the host copies of parked
 * and kept chunks (host-backed mappings, not allocations), and what loads in flight will pin. */
int64_t Fleet::host_held() {
    int64_t pinned = 0, mapped = 0, n = 0;
    rad_dev_alloc_totals(RAD_MEM_HOST_PINNED, &pinned, &n);
    rad_dev_alloc_totals(RAD_MEM_HOST_MAPPED, &mapped, &n);
    return pinned + mapped + dev_page_host_bytes() + host_reserve_.load();
}

int64_t Fleet::host_room() {
    return std::max<int64_t>(std::min(host_budget_ - host_held(),
                                      host_available() - host_reserve_.load() - host_floor_), 0);
}

bool Fleet::release_spares(const std::vector<Model*>& parked, int64_t need) {
    std::lock_guard<std::recursive_mutex> room(room_mu_);
    for (Model* m : parked) {
        if (host_room() >= need) return true;
        int expect = kIdle;
        if (!m->op.compare_exchange_strong(expect, kEvict)) continue;
        const int64_t n = (m->engine && m->parked) ? m->engine->release_host_spare() : 0;
        m->op.store(kIdle);
        if (n > 0)
            RAD_INFO("model %s: its snapshot store's %s of pinned host memory released while it is "
                     "parked", m->entry.name.c_str(), humanb(n).c_str());
    }
    return host_room() >= need;
}

/* Another model's load or return is in flight: its host pins are counted twice until it ends (its
 * reservation and what it has pinned so far), so host room read beside it is short of the truth. */
bool Fleet::loading_beside(const Model& m) {
    std::lock_guard<std::recursive_mutex> room(room_mu_);
    for (auto& o : models_) {
        const int op = o->op.load();
        if (o.get() != &m && (op == kLoad || op == kRestore)) return true;
    }
    return false;
}

/* No other model holds an engine and none is coming or going: nothing is left that could give host
 * memory back. */
bool Fleet::alone_on_host(const Model& m) {
    std::lock_guard<std::recursive_mutex> room(room_mu_);
    std::lock_guard<std::mutex> lk(mu_);
    for (auto& o : models_)
        if (o.get() != &m && (o->op.load() != kIdle || o->engine)) return false;
    return true;
}

/* Another load, begun before this one, waits for host memory: neither can take room from the
 * other while both are in flight, so the later one gives way. */
bool Fleet::host_wait_ahead(const Model& m) {
    std::lock_guard<std::recursive_mutex> room(room_mu_);
    const uint64_t mine = m.wait_since_ns.load();
    for (auto& o : models_) {
        if (o.get() == &m || !o->waiting_host.load()) continue;
        /* A model yielding to an exclusive partner before reserving host memory is waiting for its
         * partner to load, not for host room; letting it block host_wait_ahead deadlocks both the
         * partner and any later load on the fleet. */
        if (o->pools_held.load() == 0 && exclusive_partner_yields(*o)) continue;
        const uint64_t since = o->wait_since_ns.load();
        if (mine == 0 || since < mine || (since == mine && std::less<const Model*>()(o.get(), &m)))
            return true;
    }
    return false;
}

/* Why a load of `m` that pins `need` in all can never start, or empty: the host's figure with all
 * this process pins given back, but what the models it may not take from (pinned, or of higher
 * priority, as in make_host_room) pin or have counted on, less the floor, is short of it. */
std::string Fleet::never_fits(const Model& m, int64_t need, bool* pin_caused) {
    std::lock_guard<std::recursive_mutex> room(room_mu_);
    std::lock_guard<std::mutex> lk(mu_);
    int64_t kept = 0;
    std::string pinned_keeper, priority_keeper;
    int64_t pinned_holds = 0, priority_holds = 0;
    for (auto& o : models_) {
        if (o.get() == &m) continue;
        const bool immune =
            o->pinned.load(std::memory_order_acquire) || o->entry.priority > m.entry.priority;
        if (!immune) continue;
        const int64_t holds = std::max(o->engine ? o->engine->host_pinned_bytes() : 0,
                                       o->pools_held.load());
        kept += holds;
        if (o->pinned.load(std::memory_order_acquire)) {
            if (pinned_keeper.empty()) pinned_keeper = o->entry.name;
            pinned_holds += holds;
        } else {
            if (priority_keeper.empty()) priority_keeper = o->entry.name;
            priority_holds += holds;
        }
    }
    const int64_t most =
        host_available() + host_held() - host_reserve_.load() - kept - host_floor_;
    if (need <= most) return {};
    if (pin_caused) *pin_caused = !pinned_keeper.empty();
    std::string why = "it pins " + humanb(need) + " of host memory and at most " +
                      humanb(std::max<int64_t>(most, 0)) +
                      " could ever be made free above the host's floor (" + humanb(host_floor_) +
                      ", memory.host-floor-mib)";
    /* The operator-facing truth: a refusal caused by the pin is the choice holding, not the fleet
     * breaking — name the keeper and the remedy. Pinned outranks priority in the telling because
     * only the pin is the operator's own act; priority keepers are fleet policy and yield to a
     * deliberate choose. */
    if (!pinned_keeper.empty())
        why += "; '" + pinned_keeper + "' is the chosen resident (pinned, counting " +
               humanb(pinned_holds) + ") — to run '" + m.entry.name +
               "', choose it deliberately and the pinned model retires gracefully"
               " (POST /admin/models/" + m.entry.name + "/choose, or activate it in the TUI)";
    else if (!priority_keeper.empty())
        why += "; higher-priority '" + priority_keeper + "' counts " + humanb(priority_holds) +
               " — free host memory, or choose '" + m.entry.name + "' deliberately";
    return why;
}

/* Room to pin `need` during a load. As in the load's first wait, beside another load in flight
 * parked and idle models go only after ten seconds, once a load counted twice has passed. A load
 * that has to wait while an earlier one waits ends its start instead, and starts again once that
 * one is in. */
bool Fleet::load_host_room(Model& m, int64_t need, int64_t own, bool reserve) {
    // A new pool must reserve the room in the same critical section that found it. A check
    // of already reserved pools (own) does not count them a second time.
    auto commit_reservation = [&] {
        if (!reserve) return;
        m.pools_held.fetch_add(need);
        host_reserve_.fetch_add(need);
    };
    m.no_room.clear();
    {
        /* There already: a warm-up needs no budget for a pin that leaves the host its floor. */
        std::lock_guard<std::recursive_mutex> room(room_mu_);
        if (host_available() - host_reserve_.load() + own - host_floor_ >= need) {
            commit_reservation();
            return true;
        }
    }
    /* Never there: it fails at once, evicting nothing, and no later load gives way to it. */
    m.no_room = never_fits(m, need + (own > 0 ? 0 : m.pools_held.load()), &m.no_room_by_pin);
    if (!m.no_room.empty()) {
        RAD_INFO("model %s: %s", m.entry.name.c_str(), m.no_room.c_str());
        return false;
    }
    m.no_room_by_pin = false;
    /* Before its grant a load holds a guess of VRAM, which what pins this memory may be waiting
     * for (a parked model coming back): they would wait for each other. The guess goes while it
     * waits; the grant makes room for the exact claim. */
    if (own == 0) {
        std::lock_guard<std::mutex> lk(mu_);
        for (Reservation& r : reserved_)
            if (r.m == &m) r.claim = 0;
    }
    const bool warm = m.warm.load();
    Engine* const eng = m.engine.get();
    if (eng) eng->bringup_pause();
    bool ok = false;
    /* Holding no VRAM it can wait as long as for VRAM. Past its grant, a minute at most: it holds its
     * VRAM here, which what pins the memory may be waiting for, and the failed start lets go of it. */
    const int64_t tries = warm ? 1 : own == 0 ? std::max<int64_t>(fc_.load_timeout_ms / 200, 300) : 300;
    const WaitClock wait_clock(m.wait_since_ns);
    const Raised flag(m.waiting_host);
    for (int64_t i = 0; i < tries && !ok && !g_stop.load() && !stop_here(m); ++i) {
        if (!warm && host_wait_ahead(m)) {
            RAD_INFO("model %s: an earlier load waits for host memory; this one starts again once "
                     "that one is in", m.entry.name.c_str());
            m.room_retry.store(true);
            break;
        }
        /* As in load_op: without a load in flight beside this one the figure is exact, and parked
         * and idle models give their host memory at once. */
        const bool exact = !warm && !loading_beside(m);
        {
            std::lock_guard<std::recursive_mutex> room(room_mu_);
            ok = make_host_room(need, &m, !warm, !warm && (exact || i >= 50),
                                !warm && (i >= 150 || (exact && i >= 10)), own);
            if (ok) commit_reservation();
        }
        if (ok) break;
        /* What the checks above see: the host's figure, and the floor with what loads in flight
         * have counted on, less this load's own part of that. */
        const std::string avail = humanb(host_available());
        const std::string kept = humanb(host_floor_ + host_reserve_.load() - own);
        if (i + 1 >= tries) {
            RAD_INFO("model %s: %s of host memory to pin could not be made free (%s available, %s of "
                     "it kept free, memory.host-floor-mib)", m.entry.name.c_str(), humanb(need).c_str(),
                     avail.c_str(), kept.c_str());
            break;
        }
        if (i == 0)
            RAD_INFO("model %s: waiting for %s of host memory to pin (%s available, %s of it kept "
                     "free, memory.host-floor-mib)", m.entry.name.c_str(), humanb(need).c_str(),
                     avail.c_str(), kept.c_str());
        /* A host that every other model has left has no more to give, and the rest of the load
         * timeout would pass with nothing changing. */
        if ((i >= 150 || (exact && i >= 10)) && alone_on_host(m)) {
            RAD_INFO("model %s: %s of host memory to pin is not there with every other model "
                     "unloaded (%s available, %s of it kept free, memory.host-floor-mib)",
                     m.entry.name.c_str(), humanb(need).c_str(), avail.c_str(), kept.c_str());
            break;
        }
        std::this_thread::sleep_for(std::chrono::milliseconds(200));
    }
    if (eng) eng->bringup_resume();
    return ok;
}

bool Fleet::make_host_room(int64_t need, const Model* keep, bool force, bool unload_parked, bool take_busy,
                           int64_t own, bool evict) {
    std::lock_guard<std::recursive_mutex> room(room_mu_);
    /* A load is held to the host's floor alone; the budget (--host-mib) is what parks' copies may
     * fill, and pinned tables past it are no reason to clear out the other models. */
    auto fits = [&] {
        return force ? host_available() - host_reserve_.load() + own - host_floor_ >= need
                     : host_room() >= need;
    };
    if (fits()) return true;
    /* Idle staging pools (sweep rings/windows, paging scratch) and glibc arenas first: they belong
     * to no model and returning them costs no eviction (#718). */
    trim_host_caches(/*drop_pinned_pools=*/true);
    if (fits()) return true;
    /* Kept copies first: they cost the next park a copy, nothing more. */
    for (auto& m : models_) {
        if (m.get() == keep || m->op.load() != kIdle || !m->engine || m->parked) continue;
        dev_page_drop_copies(m->engine->owner());
        if (fits()) return true;
    }
    std::vector<Model*> parked;
    for (auto& m : models_)
        if (m.get() != keep && m->op.load() == kIdle && m->engine && m->parked) parked.push_back(m.get());
    std::sort(parked.begin(), parked.end(), [](Model* a, Model* b) { return a->parked_ns < b->parked_ns; });
    const auto together = keep ? group_partners(keep->entry.name, Group::Kind::Together)
                               : std::vector<std::string>{};
    auto may_unload = [&](const Model* m) {
        if (m->pinned.load(std::memory_order_acquire)) return false;
        if (keep && m->entry.priority > keep->entry.priority) return false;
        if (std::find(together.begin(), together.end(), m->entry.name) != together.end())
            return false;
        return true;
    };
    /* Parked models' snapshot stores next: pinning one again costs its restore a fraction of a
     * second (Engine::release_host_spare). */
    (void)release_spares(parked, need);
    if (fits()) return true;
    /* Parked host copies with another copy (on the drive, or the container a weights pool is
     * refilled from) let their host memory go, longest parked first. */
    for (Model* m : parked) {
        int expect = kIdle;
        if (!m->op.compare_exchange_strong(expect, kEvict)) continue;
        if (m->engine && m->parked) {
            join_spill(*m);
            dev_page_drop_host(m->engine->owner());
        }
        m->op.store(kIdle);
        if (fits()) return true;
    }
    /* Without a disk tier the longest-parked models unload. With one, a park that finds no host
     * room writes straight to disk instead. Not for a park's own copy (`evict` false): the model
     * being parked unloads when its copy has no room, which costs one model its place where this
     * cost every parked one theirs. */
    if ((fc_.disk_tier.empty() || force) && evict)
        for (Model* m : parked) {
            int expect = kIdle;
            if (!m->op.compare_exchange_strong(expect, kUnload)) continue;
            if (!fc_.disk_tier.empty()) {
                /* The background spill pauses while a model loads, so it is done here. */
                join_spill(*m);
                const auto t0 = std::chrono::steady_clock::now();
                const int64_t n = dev_page_spill(m->engine->owner(), fc_.disk_tier);
                if (n >= 0) {
                    dev_page_drop_host(m->engine->owner());
                    if (n > 0)
                        RAD_INFO("model %s: %s of its parked copies written to disk in %.1f s for host room",
                                 m->entry.name.c_str(), humanb(n).c_str(), secs_since(t0));
                } else if (may_unload(m)) {
                    unload(*m, 0, "its host memory is wanted and its copies could not go to disk");
                }
            } else if (may_unload(m)) {
                unload(*m, 0, "its host memory is wanted for another park");
            }
            m->op.store(kIdle);
            if (fits()) return true;
        }
    /* Last, what parked models still pin (an expert pool, a KV tier's arena): a parked model comes
     * back by loading, and the load asking for this could not start at all otherwise. */
    if (unload_parked)
        for (Model* m : parked) {
            if (!may_unload(m)) continue;
            int expect = kIdle;
            if (!m->op.compare_exchange_strong(expect, kUnload)) continue;
            join_spill(*m);
            unload(*m, 0, "a load needs the host memory it pins");
            m->op.store(kIdle);
            if (fits()) return true;
        }
    /* And a resident model with nothing to do, least recently used first, unless it outranks the
     * model loading. With `take_busy`, also one at work whose quantum has run out, as for VRAM: two
     * models that cannot share the host would otherwise never take turns. */
    if (unload_parked) {
        const uint64_t now = rad_mono_ns();
        std::vector<Model*> idle, busy;
        for (auto& m : models_) {
            if (m.get() == keep || !m->engine || m->parked || !m->resident ||
                m->pinned.load(std::memory_order_acquire) ||
                m->op.load() != kIdle || (keep && m->entry.priority > keep->entry.priority))
                continue;
            const auto a = front_.activity(m->entry.name);
            if (a.leases == 0 && a.waiting == 0 && m->engine->background_jobs() == 0) {
                /* Just arrived and not yet used: the requests it came for are on their way. One
                 * that has answered since it came on is idle. */
                if (a.last_used_ns >= m->on_ns || (now > m->on_ns && now - m->on_ns > 10000000000ull))
                    idle.push_back(m.get());
            } else if (take_busy && !swap_held(*m, a, keep, now)) {
                /* `keep` is the waiting model whose wait_since_ns bounds swap-hold. */
                busy.push_back(m.get());
            }
        }
        /* What frees the most first: unloading a small model for a load that wants tens of GiB
         * costs its next request a load and brings the room no nearer. Snapshot keys before sort. */
        struct HostCand { Model* m; int64_t pinned; uint64_t last_used_ns; bool busy; };
        auto sort_cands = [&](const std::vector<Model*>& src, bool is_busy) {
            std::vector<HostCand> out;
            out.reserve(src.size());
            for (Model* m : src)
                out.push_back(HostCand{ m, m->engine ? m->engine->host_pinned_bytes() : 0,
                                        front_.activity(m->entry.name).last_used_ns, is_busy });
            std::sort(out.begin(), out.end(), [](const HostCand& a, const HostCand& b) {
                if (a.pinned != b.pinned) return a.pinned > b.pinned;
                return a.last_used_ns < b.last_used_ns;
            });
            return out;
        };
        std::vector<HostCand> ordered = sort_cands(idle, false);
        std::vector<HostCand> ordered_busy = sort_cands(busy, true);
        ordered.insert(ordered.end(), ordered_busy.begin(), ordered_busy.end());
        for (const HostCand& hc : ordered) {
            Model* m = hc.m;
            const bool at_work = hc.busy;
            int expect = kIdle;
            if (!m->op.compare_exchange_strong(expect, kUnload)) continue;
            join_spill(*m);
            unload(*m, at_work ? fc_.drain_timeout_ms : 0, "a load needs the host memory it pins");
            m->op.store(kIdle);
            if (fits()) return true;
        }
    }
    return fits();
}

/* ------------------------------------------------------------------ work */

int Fleet::grant(Model& m, const VramAsk& ask, VramGrant* grant, std::string* why) {
    const Config& cfg = m.entry.cfg;
    int64_t claim = 0;
    if (cfg.given.count("--gpu-memory-mib")) {
        claim = cfg.gpu_memory_mib * kMiB;
        if (claim < ask.need) {
            *why = "gpu-memory-mib " + std::to_string(cfg.gpu_memory_mib) + " is below the " +
                   std::to_string((ask.need + kMiB - 1) / kMiB) + " MiB it needs";
            return RAD_E_NOMEM;
        }
    } else {
        claim = flex_claim(ask.need, ask.want, ask.kv_fixed, ask.kv_ceiling, ask.kv_one,
                           ask.max_tokens, ask.experts, ask.expert_floor, m.entry.flex.kv_min_tokens,
                           m.entry.flex.experts_min_mib);
        /* If a model's one-sequence KV floor (kv_one) pushes its claim past the entire physical
         * card (e.g. an image generator with default max-model-len on a 32 GiB card), no eviction
         * can ever satisfy `claim`. Cap upfront to the card's usable VRAM when the hard floor
         * (without kv_one) fits, so make_room() plans an achievable eviction instead of failing
         * and ping-ponging across cards. */
        const int64_t card_cap = smallest_card(ask.cards);
        if (ask.kv_one > ask.kv_fixed && card_cap != INT64_MAX && claim > card_cap) {
            int64_t max_hr = 0;
            for (int c : ask.cards) max_hr = std::max(max_hr, headroom_on(c));
            const int64_t hard_floor = std::max<int64_t>(ask.need - ask.kv_one + ask.kv_fixed, 0);
            const int64_t usable = std::max<int64_t>(card_cap - max_hr - 1024 * kMiB, 0);
            if (usable >= hard_floor + kMiB) {
                RAD_INFO("model %s: fleet claim capped from %s to %s for card(s) %s "
                         "(below one full-length sequence's cache floor; cache will size to fit)",
                         m.entry.name.c_str(), humanb(claim).c_str(), humanb(usable).c_str(),
                         cards_str(ask.cards).c_str());
                claim = usable;
            }
        }
    }
    /* The model now holds the lock itself, so it stops counting as a bring-up in progress and
     * its provisional reservation is dropped while it plans the exact claim. */
    m.starting.store(false);
    {
        std::lock_guard<std::mutex> lk(mu_);
        for (Reservation& r : reserved_)
            if (r.m == &m) r.claim = 0;
    }
    /* What the engine has allocated before its grant counts against its own claim already. */
    std::map<int, int64_t> need;
    for (int c : ask.cards)
        need[c] = std::max<int64_t>(claim - dev_owner_bytes(m.engine ? m.engine->owner() : 0, c), 0);
    auto commit_claim = [&](int64_t granted) {
        grant->common = granted;
        /* The caller holds room_mu_, and this model's guess is already cleared.
         * Reserve only the surplus over the most constrained card, never evict for it.
         * A first-use margin leaves room for driver growth beyond the plan. */
        if (ask.extra_expert_room && ask.cards.size() > 1 && ask.want > granted &&
            m.entry.flex.experts_max_mib < 0 &&
            std::any_of(ask.cards.begin(), ask.cards.end(),
                        [&](int c) { return card_headroom_mib_.count(c) != 0; })) {
            const int owner = m.engine ? m.engine->owner() : 0;
            grant->expert_extra.reserve(ask.cards.size());
            for (int c : ask.cards)
                grant->expert_extra.push_back(room_on(c) + (owner ? dev_owner_bytes(owner, c) : 0));
            const int64_t least = *std::min_element(grant->expert_extra.begin(),
                                                    grant->expert_extra.end());
            for (int64_t& room : grant->expert_extra) {
                const int64_t extra = std::min({room - least, room - granted - 256 * kMiB,
                                                ask.want - granted});
                room = std::max<int64_t>(extra / kMiB, 0) * kMiB;
            }
        }
        std::lock_guard<std::mutex> lk(mu_);
        m.claim = granted;
        for (Reservation& r : reserved_)
            if (r.m == &m) {
                r.owner = m.engine ? m.engine->owner() : 0;
                r.cards = ask.cards;
                r.claim = granted;
                r.expert_extra = grant->expert_extra;
            }
    };
    /* A model whose one-sequence KV floor (kv_one) pushes its claim past an entire empty card
     * (e.g. an image generator with default max-model-len 33600 on a 32 GiB card) cannot satisfy
     * make_room even after evicting every other model on its cards. Run this check inside
     * make_room_waiting under the SAME room_mu_ hold as make_room() so no parked model can restore
     * onto the newly emptied card during a 3-second unreserved wait gap. */
    auto try_empty_card_cap = [&]() -> bool {
        if (g_stop.load() || cfg.given.count("--gpu-memory-mib") ||
            ask.kv_one <= ask.kv_fixed || ask.cards.empty())
            return false;
        const auto excl = group_partners(m.entry.name, Group::Kind::Exclusive);
        bool others = false;
        {
            std::lock_guard<std::mutex> lk(mu_);
            for (const auto& mp : models_) {
                const Model& o = *mp;
                if (&o == &m) continue;
                const bool is_excl =
                    std::find(excl.begin(), excl.end(), o.entry.name) != excl.end();
                const int oop = o.op.load();
                const bool active_op = (oop == kLoad || oop == kRestore) &&
                                       !o.waiting.load() && !o.waiting_host.load();
                if ((o.resident && (touches(o.cards, need) || is_excl)) ||
                    (o.parked && is_excl) ||
                    (active_op && (touches(o.cards, need) || is_excl))) {
                    others = true;
                    break;
                }
            }
            for (const Reservation& r : reserved_)
                if (r.m != &m && r.claim > 0 && touches(r.cards, need)) {
                    others = true;
                    break;
                }
        }
        if (others) return false;
        trim_spares(ask.cards);
        (void)close_idle_queues(m, need);
        const uint32_t owner = m.engine ? m.engine->owner() : 0;
        auto measure_avail = [&]() {
            int64_t a = INT64_MAX;
            for (int c : ask.cards)
                a = std::min(a, room_on(c) + dev_owner_bytes(owner, c));
            return a;
        };
        int64_t avail = measure_avail();
        if (avail < claim) {
            /* The card is empty and m's own claim already budgets its hardware queues; closing
             * kept queues down to 0 avoids double-counting queue_keep_ (~164 MiB) against avail. */
            if (trim_quiet_queues(m, ask.cards, 0, "empty card room") > 0)
                avail = measure_avail();
        }
        if (avail >= claim) {
            commit_claim(claim);
            return true;
        }
        const int64_t hard_floor =
            std::max<int64_t>(ask.need - ask.kv_one + ask.kv_fixed, 0);
        if (avail < claim && avail >= hard_floor + kMiB) {
            /* Leave a small cushion for VRAM fragmentation when paging back in after park;
             * models that never park (park: unload) or tiered MoEs whose experts need every MiB
             * of the empty card take avail directly (room_on already reserves headroom). */
            const int64_t cushion =
                (m.entry.park.ram == ParkSpec::Ram::Never || ask.expert_floor > 0) ? 0 : 256 * kMiB;
            const int64_t capped = std::max(avail - cushion, hard_floor + kMiB);
            RAD_INFO("model %s: fleet claim capped from %s to %s on empty card(s) %s "
                     "(below one full-length sequence's cache floor; cache will size to fit)",
                     m.entry.name.c_str(), humanb(claim).c_str(), humanb(capped).c_str(),
                     cards_str(ask.cards).c_str());
            claim = capped;
            commit_claim(claim);
            return true;
        }
        return false;
    };
    /* Waiting for room, the engine lets other engines' bring-ups go on (it takes the lock back
     * before it carries on). */
    Engine* const eng = m.engine.get();
    if (eng) eng->bringup_pause();
    int wrc = make_room_waiting(m, need, why, [&] { commit_claim(claim); },
                                m.warm.load() ? 0 : -1, try_empty_card_cap);
    if (wrc < 0 && !g_stop.load() && cards_of(m).size() > ask.cards.size()) {
        /* If another card can now serve this model (either because we just learned a larger real
         * claim than the initial file-size guess, or because a higher-priority/pinned model landed
         * on ask.cards while we were starting), retry load_op() so choose_cards() moves to it.
         * Never ping-pong across equal-sized cards when claim exceeds the physical card capacity. */
        const int64_t cap = smallest_card(ask.cards);
        const int64_t learned = (cap != INT64_MAX) ? std::min(claim, cap) : claim;
        std::lock_guard<std::recursive_mutex> room(room_mu_);
        {
            std::lock_guard<std::mutex> lk(mu_);
            if (learned > m.claim) m.claim = learned;
        }
        std::vector<int> alt;
        std::string alt_why;
        if (choose_cards(m, m.entry.cfg, &alt, &alt_why) && alt != ask.cards) {
            const int64_t alt_cap = smallest_card(alt);
            if (claim <= cap || (alt_cap != INT64_MAX && alt_cap >= claim))
                m.room_retry.store(true);
        }
    }
    if (eng) eng->bringup_resume();
    if (wrc < 0) {
        const int64_t cap = smallest_card(ask.cards);
        if (cap == INT64_MAX || claim <= cap) {
            const auto excl = group_partners(m.entry.name, Group::Kind::Exclusive);
            std::lock_guard<std::mutex> lk(mu_);
            for (const Reservation& r : reserved_)
                if (r.m != &m && r.claim > 0 && r.m->starting.load() && touches(r.cards, need))
                    m.room_retry.store(true);
            for (const auto& mp : models_) {
                const Model& o = *mp;
                if (&o == &m) continue;
                if (std::find(excl.begin(), excl.end(), o.entry.name) != excl.end() &&
                    (o.starting.load() || o.op.load() == kLoad || o.op.load() == kRestore))
                    m.room_retry.store(true);
            }
        }
        return wrc;
    }
    return RAD_OK;
}

/* A failed start's kind (Front::fail): out of room, its weights unreadable, a model this build or
 * these cards cannot run, or anything else. */
static const char* load_code(int s) {
    switch (s) {
    case RAD_E_NOMEM: case RAD_E_FULL: return "insufficient_memory";
    case RAD_E_IO: case RAD_E_NOTFOUND: case RAD_E_FORMAT: return "weights_unavailable";
    case RAD_E_SHAPE: case RAD_E_DTYPE: case RAD_E_NOKERNEL: case RAD_E_NOSCHEMA: case RAD_E_SCHEMA:
    case RAD_E_ABI: case RAD_E_UNSUPPORTED: return "unsupported";
    default: return "load_failed";
    }
}

void Fleet::fail(Model& m, const std::string& why, const char* code) {
    m.room_retries = 0;
    /* A warm load that finds no room is not a failure: nobody asked for the model yet. */
    if (m.warm.exchange(false)) {
        {
            std::lock_guard<std::mutex> lk(mu_);
            m.resident = false;
            m.cards.clear();
        }
        RAD_INFO("warm-up: %s stays cold: %s", m.entry.name.c_str(), why.c_str());
        front_.abandon(m.entry.name);
        return;
    }
    {
        std::lock_guard<std::mutex> lk(mu_);
        m.error = why;
        m.error_code = code;
        ++m.failures;
        m.resident = false;
        m.cards.clear();
    }
    RAD_ERR("model %s: not loaded: %s", m.entry.name.c_str(), why.c_str());
    front_.fail(m.entry.name, why, code, 15000);
}

std::string Fleet::choose(const std::string& name, std::vector<std::string>* retiring) {
    std::lock_guard<std::mutex> lk(mu_);
    Model* m = find(name);
    if (!m) return "no model '" + name + "' is configured";
    m->entry.pin = true;
    m->pinned.store(true, std::memory_order_release);
    for (auto& o : models_) {
        if (o.get() == m) continue;
        if (o->entry.pin) {
            o->entry.pin = false;
            o->pinned.store(false, std::memory_order_release);
        }
        if (o->engine && retiring) retiring->push_back(o->entry.name);
    }
    demand_locked(name);
    return std::string();
}

bool Fleet::demanded(const Model& m) {
    if (m.pinned.load(std::memory_order_acquire)) return true;
    const server::Front::Activity a = front_.activity(m.entry.name);
    if (a.leases > 0 || a.waiting > 0) return true;
    std::lock_guard<std::mutex> lk(mu_);
    return admin_waits_.count(m.entry.name) > 0;
}

bool Fleet::cancel_load(const std::string& name, bool unwanted) {
    Model* m = find(name);
    if (!m) return false;
    const bool wanted = demanded(*m);
    if (unwanted && wanted) return false;
    std::lock_guard<std::mutex> lk(mu_);
    /* Not started yet (queued, or behind work of its own): its demand goes. A request waiting
     * asks again on its own (Front::wait), so this is only done when none does. */
    if (!wanted) {
        demands_.erase(std::remove(demands_.begin(), demands_.end(), name), demands_.end());
        dropped_.push_back(name);
    }
    const int op = m->op.load();
    if (op != kLoad && op != kRestore) return false;
    const int kind = unwanted ? kCancelUnwanted : kCancelAlways;
    if (m->cancel.load() < kind) m->cancel.store(kind);
    return true;
}

bool Fleet::stop_here(Model& m) {
    int c = m.cancel.load();
    /* A request that came since the admin load's client left keeps the load. */
    if (c == kCancelUnwanted) {
        const int to = demanded(m) ? kCancelNone : kCancelStopped;
        if (m.cancel.compare_exchange_strong(c, to)) c = to;
    }
    return c != kCancelNone;
}

void Fleet::stay_cold(Model& m) {
    m.room_retries = 0;
    m.load_again = false;
    m.warm.store(false);
    {
        std::lock_guard<std::mutex> lk(mu_);
        m.resident = false;
        m.cards.clear();
    }
    front_.abandon(m.entry.name);
}

/* Called as the op ends with Model::cancel raised, at a safe point or after the op came through
 * all of them. An unload's cancel unloads what was built, draining what it served meanwhile; a
 * device fence that refuses keeps it serving. An admin client's that left keeps a model that came
 * in, or stayed parked. Either leaves one with nothing built cold. */
void Fleet::finish_cancel(Model& m) {
    const int kind = m.cancel.load();
    m.load_again = false;
    if (m.engine && kind == kCancelAlways) (void)unload(m, fc_.drain_timeout_ms, "its load was cancelled");
    bool stopped = false;
    if (!m.engine) {
        stay_cold(m);
        RAD_INFO("model %s: its load was cancelled; it stays cold", m.entry.name.c_str());
        stopped = true;
    } else if (m.parked) {
        /* A restore that stopped, or whose unload a fence refused: parked again, not loading. */
        front_.abandon(m.entry.name);
        front_.set_parked(m.entry.name, true);
        RAD_INFO("model %s: its restore was cancelled; it stays parked", m.entry.name.c_str());
        stopped = kind != kCancelAlways;
    }
    std::lock_guard<std::mutex> lk(mu_);
    if (stopped) ++m.cancels;
    int expect = kind;
    m.cancel.compare_exchange_strong(expect, kCancelNone);
}

bool Fleet::start_op(Model& m, int op) {
    int expect = kIdle;
    if (!m.op.compare_exchange_strong(expect, op)) return false;
    if (op == kLoad || op == kRestore) front_.loading(m.entry.name);
    if (m.worker.joinable()) m.worker.join();
    m.worker = std::thread([this, &m, op] {
        if (op == kLoad) load_op(m);
        else if (op == kRestore) restore_op(m);
        else if (op == kEvict) park_op(m, "idle for its ttl");
        else if (op == kFill) fill_op(m);
        else if (op == kYield) yield_op(m);
        /* A cancel asked up to the moment the op goes idle is seen here, past the last safe point. */
        for (;;) {
            {
                std::lock_guard<std::mutex> lk(mu_);
                if (m.cancel.load() == kCancelNone) {
                    m.op.store(kIdle);
                    break;
                }
            }
            finish_cancel(m);
        }
        if (std::exchange(m.load_again, false)) demand(m.entry.name);
        std::lock_guard<std::mutex> lk(mu_);
        cv_.notify_all();
    });
    return true;
}

void Fleet::park_op(Model& m, const std::string& why) {
    if (!m.engine || m.parked) return;
    if (m.entry.park.ram == ParkSpec::Ram::Never || park(m, {}, why) < 0) unload(m, fc_.drain_timeout_ms, why);
}

/* A parked model's chunks whose only copy is on the drive come into host memory a batch at a
 * time while the fleet is quiet (§8.6), so its next restore copies over the link. They are
 * copies of copies: make_host_room lets them go first. */
void Fleet::fill_op(Model& m) {
    if (!m.engine || !m.parked) return;
    // Size and reserve the fill together with parks and load reservations. The transfer itself
    // runs without room_mu_: a slow drive must not hold up another model's room decision.
    std::unique_lock<std::recursive_mutex> room_lock(room_mu_);
    /* A GiB at a time: a restore asked for meanwhile waits for one batch at most. */
    constexpr int64_t kBatch = (int64_t)1 << 30;
    if (host_room() - kFillSlack - Engine::kRefillHost < kBatch) {
        /* Snapshot stores of parked models are worth less than weights on the drive: pinning one
         * again takes a fraction of a second, reading a GiB back from the drive far longer. */
        std::vector<Model*> parked;
        for (auto& o : models_)
            if (o->engine && o->parked && (o.get() == &m || o->op.load() == kIdle)) parked.push_back(o.get());
        (void)release_spares(parked, kBatch + kFillSlack + Engine::kRefillHost);
    }
    /* The fill's own refill holds up to Engine::kRefillHost while it runs. */
    const int64_t room = host_room() - kFillSlack - Engine::kRefillHost;
    /* No room: asked again after a while, not every scheduler round. */
    if (room < kBatch / 4) {
        fill_wait_ns_.store(rad_mono_ns() + 5000000000ull);
        return;
    }
    const int64_t budget = std::min(room, kBatch);
    const int64_t reserved = budget + Engine::kRefillHost;
    host_reserve_.fetch_add(reserved);
    room_lock.unlock();
    const auto t0 = std::chrono::steady_clock::now();
    int64_t n;
    {
        struct FillReservation {
            std::atomic<int64_t>& total;
            int64_t bytes;
            ~FillReservation() { total.fetch_sub(bytes); }
        } hold{ host_reserve_, reserved };
        n = m.engine->fill_host(budget);
    }
    if (n < 0) {
        RAD_WARN("model %s: reading its parked copy into host memory failed: %s", m.entry.name.c_str(),
                 rad_dev_last_error());
        std::lock_guard<std::mutex> lk(mu_);
        m.filled = -1;   /* not tried again this park */
        return;
    }
    /* Every chunk filled has its drive copy, so the host copies may go whenever host memory is
     * wanted. */
    {
        std::lock_guard<std::mutex> slk(m.spill_mu);
        if (!m.spill.joinable() || (m.spill_end && m.spill_end->load())) {
            if (m.spill.joinable()) m.spill.join();
            m.spill_done = std::make_shared<std::atomic<bool>>(true);
        }
    }
    const int64_t rest = dev_page_fillable(m.engine->owner());
    std::lock_guard<std::mutex> lk(mu_);
    m.filled += n;
    m.fill_s += secs_since(t0);
    if (rest == 0 || host_room() - kFillSlack < kBatch / 4)
        RAD_INFO("model %s: %s of its parked copy read into host memory in %.1f s%s", m.entry.name.c_str(),
                 humanb(m.filled).c_str(), m.fill_s,
                 rest > 0 ? (", " + humanb(rest) + " left on the drive (host memory is full)").c_str() : "");
}

void Fleet::restore_op(Model& m) {
    if (!m.engine) {
        load_op(m);
        return;
    }
    if (!m.parked) return;
    const auto t0 = std::chrono::steady_clock::now();
    front_.loading(m.entry.name);
    std::optional<InFlight> in_flight;
    in_flight.emplace(loads_in_flight_);
    settle_flex();
    join_spill(m);
    std::map<int, int64_t> need = dev_page_out_bytes(m.engine->owner());
    /* A one-step model (§7.5) whose cards lack the room for all of it right now serves at once,
     * its weights parked in host memory read in place, rather than wait for room or move another
     * model for it: each of its requests reads them over the link once, as the restore would. */
    bool in_place = false;
    if (m.engine->one_step() && m.entry.park.restore == ParkSpec::Restore::Auto) {
        const std::map<int, int64_t> part = dev_page_out_bytes(m.engine->owner(), true);
        in_place = part != need && !fits_free(need);
        if (in_place) need = part;
    }
    std::string why;
    /* A parked model comes back on its own cards. A fresh load could pick others, but needs as
     * much room; it is worth it only where other homogeneous card choices exist, and only after a
     * while. */
    size_t eligible = 0;
    for (const auto& grp : group_by_arch(cards_of(m)))
        if (grp.size() >= m.cards.size()) eligible += grp.size();
    const bool elsewhere = eligible > m.cards.size();
    std::unique_lock<std::recursive_mutex> room(room_mu_, std::defer_lock);
    int rrc = RAD_OK;
    bool yielded = false;
    /* Held across restore_op (including any fallback into load_op) so one request's total wait
     * never gets a second swap-hold window. */
    const WaitClock wait_clock(m.wait_since_ns);
    for (;;) {
        /* Until it has given way, it waits a short while at a time, so the check below runs. */
        (void)make_room_waiting(m, need, &why, {}, yielded ? -1 : 2000);
        /* Asked to stop (finish_cancel decides what becomes of it). */
        if (stop_here(m)) return;
        room.lock();
        rrc = make_room(m, need, &why);
        if (rrc >= 0 || g_stop.load()) break;
        const double waited = secs_since(t0);
        /* If every card `need` asks for is already empty of all other models, first trim kept
         * queues all the way to 0; if the old parked footprint still exceeds the empty card's
         * current free VRAM (e.g. one-time ROCr runtime/code-object growth from other models),
         * waiting until load_timeout cannot free more memory -- fall back to a fresh load now. */
        bool all_empty = !need.empty();
        for (const auto& [c, _] : need)
            if (!card_empty(c, &m)) { all_empty = false; break; }
        if (all_empty && close_idle_queues(m, need) > 0) {
            rrc = make_room(m, need, &why);
            if (rrc >= 0 || g_stop.load()) break;
        }
        if ((all_empty && waited > 3.0) || (elsewhere && waited > 20.0) ||
            waited * 1000.0 > (double)fc_.load_timeout_ms)
            break;
        /* Two returning models can each hold what is left of them where the other needs room,
         * and neither leaves while it waits: this one gives all of its part on the cards up and
         * waits on. If both do, whichever asks next has the room. */
        if (!yielded && waited > 2.0) {
            yielded = true;
            RAD_INFO("model %s: waiting to come back beside another model that waits; it parks "
                     "the rest of itself meanwhile", m.entry.name.c_str());
            (void)park(m, {}, "giving way to another model's return");
            /* A yielding park may launch a background disk-tier spill thread; join it before
             * continuing so it can never outlive the unpark below. */
            join_spill(m);
            need = dev_page_out_bytes(m.engine->owner(), in_place);
        }
        room.unlock();
        std::this_thread::sleep_for(std::chrono::milliseconds(200));
    }
    /* Stopping: it stays parked, rather than start a fresh load the shutdown would wait for. */
    if (rrc < 0 && g_stop.load()) {
        room.unlock();
        return;
    }
    if (rrc < 0) {
        RAD_INFO("model %s: no room to come back on card(s) %s (%s); it loads fresh",
                 m.entry.name.c_str(), cards_str(m.cards).c_str(), why.c_str());
        if (!unload(m, 0, "it could not come back on its cards")) {
            front_.fail(m.entry.name, "device fence prevents restore reload", "load_failed", 15000);
            return;
        }
        room.unlock();
        in_flight.reset();
        load_op(m);
        return;
    }
    const double room_s = secs_since(t0);
    /* Guarantee no background spill thread from an earlier or yielding park is running across
     * unpark() / unpark_live(). */
    join_spill(m);
    std::string w;
    /* Its snapshot store, if a squeeze on host memory released it, is pinned again first. */
    if (const int64_t pin = m.engine->host_spare_released(); pin > 0) (void)make_host_room(pin, &m);
    /* park.restore live, or a one-step model read in place: it serves at once, what is parked in
     * host memory read in place until it is moved. */
    int64_t live = 0;
    /* Room for the refill of its weights from the container while it runs, held against other
     * pins meanwhile. */
    (void)make_host_room(Engine::kRefillHost, &m);
    host_reserve_.fetch_add(Engine::kRefillHost);
    const int urc = m.entry.park.restore == ParkSpec::Restore::Live || in_place
                        ? m.engine->unpark_live(&w, &live)
                        : m.engine->unpark(&w);
    host_reserve_.fetch_sub(Engine::kRefillHost);
    if (urc < 0) {
        RAD_ERR("model %s: could not come back: %s", m.entry.name.c_str(), w.c_str());
        if (!unload(m, 0, "it could not come back")) {
            front_.fail(m.entry.name, "device fence prevents restore reload", "load_failed", 15000);
            return;
        }
        room.unlock();
        in_flight.reset();
        load_op(m);
        return;
    }
    /* What came back onto the cards: in place, `need` already left out what stays in host memory. */
    int64_t back = in_place ? 0 : -live;
    for (auto& [c, n] : need) back += n;
    const double took = secs_since(t0);
    {
        std::lock_guard<std::mutex> lk(mu_);
        m.parked = false;
        m.resident = true;
        m.out.clear();
        m.in_place = in_place && live > 0;
        m.restore_s = took;
        m.on_ns = rad_mono_ns();
        m.trip_s = took - room_s + (double)live / 25e9;   /* and the move behind it, over the link */
        ++m.restores;
        m.seq = ++seq_;
    }
    trim_spares(m.cards);
    room.unlock();
    RAD_INFO("model %s: back on card(s) %s in %.2f s (%s moved back; room %.2f s, page-in %.2f s)%s",
             m.entry.name.c_str(), cards_str(m.cards).c_str(), took, humanb(back).c_str(), room_s,
             took - room_s,
             live <= 0  ? ""
             : in_place ? ("; serving, " + humanb(live) + " read in place from host memory (no room for it "
                           "on its cards)").c_str()
                        : ("; serving, " + humanb(live) + " read from host memory until it is moved").c_str());
    if (live > 0) start_promote(m);
    {
        bool yielding = false;
        {
            std::lock_guard<std::mutex> lk(mu_);
            for (const auto& op : models_)
                if (op.get() != &m && op->waiting.load(std::memory_order_acquire) &&
                    op->entry.priority >= m.entry.priority) {
                    yielding = true;
                    break;
                }
        }
        if (!yielding)
            for (const std::string& p : group_partners(m.entry.name, Group::Kind::Together))
                demand(p);
    }
}

void Fleet::load_op(Model& m) {
    const std::string name = m.entry.name;
    const auto t0 = std::chrono::steady_clock::now();
    front_.loading(name);
    Config cfg = m.entry.cfg;
    cfg.card_headroom_mib = card_headroom_mib_;
    if (cfg.proceed_incompatible) Engine::print_unsupported_banner();
    if (!resolve_hf_model(cfg)) {
        fail(m, "its repository could not be fetched (see the log)", "weights_unavailable");
        return;
    }
    if (stop_here(m)) return;
    const InFlight in_flight(loads_in_flight_);
    settle_flex();
    { std::lock_guard<std::mutex> lk(flex_mu_); }   /* a growth already decided lands first */
    std::vector<int> chosen;
    std::string why;
    /* Its room on `chosen` until its start returns (Reservation); one per model. */
    auto reserve = [&](int64_t claim) {
        std::lock_guard<std::mutex> lk(mu_);
        for (const Reservation& r : reserved_)
            if (r.m == &m) return;
        Reservation r;
        r.m = &m;
        r.cards = chosen;
        r.claim = claim;
        reserved_.push_back(r);
    };
    auto drop_reservation = [&] {
        std::lock_guard<std::mutex> lk(mu_);
        for (size_t i = 0; i < reserved_.size(); ++i)
            if (reserved_[i].m == &m) { reserved_.erase(reserved_.begin() + (long)i); break; }
    };
    /* Its host pools, and a GiB for the load's staging windows and the small pinned buffers of
     * bring-up. */
    const int64_t pools = cfg.host_pool_mib * kMiB * std::max(cfg.tp, 1) + ((int64_t)1 << 30);
    struct Unreserve {
        std::atomic<int64_t>* r;
        std::atomic<int64_t>* mine;
        ~Unreserve() { r->fetch_sub(mine->exchange(0)); }
    } unreserve{ &host_reserve_, &m.pools_held };
    /* One WaitClock spans the entire load_op after choose_cards (host-pool wait, VRAM-guess wait,
     * and grant/host waits during engine bring-up) so sequential waits share one swap-hold bound. */
    std::optional<WaitClock> wait_clock;
    {
        std::unique_lock<std::recursive_mutex> room(room_mu_);
        if (!choose_cards(m, cfg, &chosen, &why)) {
            fail(m, why, "unsupported");
            return;
        }
        wait_clock.emplace(m.wait_since_ns);
        if (use_broker()) {
            /* The engine pins its own host pools at bring-up (an expert host pool on every rank,
             * a checkpoint store): parked copies make way first, so the host keeps its floor. A
             * load that cannot have that room does not start: pinning past the floor gets the
             * process killed by the kernel. The budget is what parks' copies may fill; a load is
             * held to the floor alone. A load in flight counts twice until it ends (its
             * reservation and the pools it has already pinned), so the room is waited for, for as
             * long as VRAM's: a model at work holds its memory until its work ends. This comes before
             * any VRAM is reserved: a load holding VRAM while it waits for host memory, and a parked
             * model pinning that memory while it waits for that VRAM, would wait for each other.
             * Beside a load waiting for host memory it does not start either: two that cannot
             * both fit would wait for each other until both time out. One that could not have the
             * room with every model it may take from unloaded fails at once, evicting nothing. */
            bool by_pin = false;
            if (std::string w = never_fits(m, pools, &by_pin); !w.empty()) {
                room.unlock();
                /* insufficient_memory, not unsupported: the model IS supported — the host is
                 * short NOW, and memory conditions change. The code governs the front's retry
                 * semantics: unsupported read as a permanent 500, where 503 + Retry-After is
                 * the honest shape of a refusal the operator can act on. A pin-caused verdict
                 * goes further: nothing frees until the operator acts, so it is coded
                 * pinned_conflict — outside the front's wait-and-hope — and refuses fast. */
                fail(m, w, by_pin ? "pinned_conflict" : "insufficient_memory");
                return;
            }
            {
                std::string pinned_excl;
                for (size_t v : exclusive_victims(m)) {
                    std::lock_guard<std::mutex> lk(mu_);
                    const Model& o = *models_[v];
                    if (o.op.load() == kIdle && o.pinned.load(std::memory_order_acquire)) {
                        pinned_excl = o.entry.name;
                        break;
                    }
                }
                if (!pinned_excl.empty()) {
                    room.unlock();
                    fail(m, "'" + pinned_excl +
                            "' is the chosen resident (pinned) in an exclusive group with '" +
                            m.entry.name + "' — to run '" + m.entry.name +
                            "', choose it deliberately and the pinned model retires gracefully"
                            " (POST /admin/models/" + m.entry.name + "/choose, or activate it in the TUI)",
                         "pinned_conflict");
                    return;
                }
            }
            int64_t free_host = 0;
            bool excl_blocked = false;
            const bool warm = m.warm.load();
            const int64_t host_tries = warm ? 1 : std::max<int64_t>(fc_.load_timeout_ms / 200, 1);
            {
                /* Raise waiting_host while polling so passing_on() sees this load as waiting
                 * (not passing) and /admin/fleet reports the wait reason. Serialize exclusive
                 * partners before reserving host pools so two cold exclusive models never deadlock
                 * holding host memory while waiting on each other for VRAM. */
                const Raised host_flag(m.waiting_host);
                for (int64_t i = 0; i < host_tries && !stop_here(m); ++i) {
                    excl_blocked = exclusive_partner_yields(m);
                    if (excl_blocked) {
                        if (g_stop.load() || warm) break;
                        room.unlock();
                        std::this_thread::sleep_for(std::chrono::milliseconds(200));
                        room.lock();
                        continue;
                    }
                    /* A load in flight counts twice, so beside one parked models go only once that
                     * has had time to pass. With none in flight the figure is exact and they go at
                     * once: a load does not wait ten seconds for memory an idle model pins. */
                    const bool exact = !loading_beside(m);
                    (void)make_host_room(pools, &m, !warm, !warm && (exact || i >= 50),
                                         !warm && (i >= 150 || (exact && i >= 10)));
                    free_host = host_available() - host_reserve_.load() - host_floor_;
                    if ((free_host >= pools && !host_wait_ahead(m)) || g_stop.load() || warm) break;
                    /* Every other model is unloaded: the host has no more to give. */
                    if (exact && i >= 10 && alone_on_host(m)) break;
                    room.unlock();
                    std::this_thread::sleep_for(std::chrono::milliseconds(200));
                    room.lock();
                }
            }
            if (stop_here(m)) {
                room.unlock();
                return;
            }
            if (g_stop.load()) {
                room.unlock();
                return;
            }
            if (excl_blocked) {
                room.unlock();
                fail(m, "an exclusive partner is still loading", "load_timeout");
                return;
            }
            if (free_host < pools) {
                const std::string w = "it pins " + humanb(pools) + " of host memory and only " +
                                      humanb(std::max<int64_t>(free_host, 0)) +
                                      " can be made free above the host's floor (" + humanb(host_floor_) +
                                      ", memory.host-floor-mib)";
                room.unlock();
                fail(m, w, "insufficient_memory");
                return;
            }
            m.pools_held.store(pools);
            host_reserve_.fetch_add(pools);
        }
        /* Room for the guess before the start: kernels allocate while the model declares (a
         * collective's buffers), before the grant could make room for the exact claim. Room
         * another model's load or park holds for the moment is waited for, not failed on. */
        if (use_broker()) {
            int64_t guess = first_guess(m.claim, cfg);
            /* A tiered plan keeps most of a large container in host memory, so the container is
             * no guess of its share of a card: never more than nine tenths of the smallest card. */
            if (const int64_t smallest = smallest_card(chosen); smallest != INT64_MAX)
                guess = std::min(guess, smallest / 10 * 9);
            std::map<int, int64_t> need;
            for (int c : chosen) need[c] = guess;
            std::string w;
            room.unlock();
            /* Its guess is reserved as soon as the room is found, so a load starting beside it
             * does not choose the same room; the grant replaces it with the exact claim. */
            const int grc = make_room_waiting(m, need, &w, [&] { reserve(guess); },
                                              m.warm.load() ? 0 : -1);
            room.lock();
            if (g_stop.load()) {
                room.unlock();
                return;
            }
            if (stop_here(m)) {
                drop_reservation();
                room.unlock();
                return;
            }
            if (grc < 0 && m.warm.load()) {
                room.unlock();
                fail(m, w, "insufficient_memory");
                return;
            }
            /* Never fall through and launch concurrently beside an active exclusive partner:
             * release our host reservation and retry once the partner clears. */
            if (grc < 0 && (exclusive_partner_yields(m) || !exclusive_victims(m).empty())) {
                drop_reservation();
                std::string pinned_keeper, priority_keeper;
                for (size_t v : exclusive_victims(m)) {
                    std::lock_guard<std::mutex> lk(mu_);
                    const Model& o = *models_[v];
                    if (o.op.load() == kIdle && o.pinned.load(std::memory_order_acquire) &&
                        pinned_keeper.empty())
                        pinned_keeper = o.entry.name;
                    else if (o.op.load() == kIdle && o.entry.priority > m.entry.priority &&
                             priority_keeper.empty())
                        priority_keeper = o.entry.name;
                }
                const bool yielding = exclusive_partner_yields(m);
                room.unlock();
                if (!pinned_keeper.empty()) {
                    fail(m, "'" + pinned_keeper +
                            "' is the chosen resident (pinned) in an exclusive group with '" +
                            m.entry.name + "' — to run '" + m.entry.name +
                            "', choose it deliberately and the pinned model retires gracefully"
                            " (POST /admin/models/" + m.entry.name + "/choose, or activate it in the TUI)",
                         "pinned_conflict");
                    return;
                }
                if (!priority_keeper.empty() && !yielding) {
                    fail(m, "higher-priority '" + priority_keeper +
                            "' is resident in an exclusive group with '" + m.entry.name +
                            "' — choose '" + m.entry.name + "' deliberately to switch"
                            " (POST /admin/models/" + m.entry.name + "/choose, or activate it in the TUI)",
                         "insufficient_memory");
                    return;
                }
                if (m.room_retries < 20) {
                    ++m.room_retries;
                    std::this_thread::sleep_for(std::chrono::milliseconds(500));
                    if (!stop_here(m) && !g_stop.load()) m.load_again = true;
                } else {
                    fail(m, w.empty() ? "exclusive partner is still active" : w, "insufficient_memory");
                }
                return;
            }
            /* No room found: reserved all the same, since it starts anyway. */
            reserve(guess);
        }
        trim_spares(chosen);
        reopen_queues(chosen);
    }
    cfg.devices = chosen;
    cfg.report_once = m.loads > 0;
    RAD_INFO("model %s: loading on card(s) %s", name.c_str(), cards_str(chosen).c_str());
    auto e = std::make_shared<Engine>(cfg);
    if (use_broker()) {
        m.broker = std::make_unique<LoadBroker>();
        m.broker->f = this;
        m.broker->m = &m;
        e->set_broker(m.broker.get());
    }
    e->set_front(&front_, m.entry.aliases);
    {
        std::lock_guard<std::mutex> lk(mu_);
        m.engine = e;   /* the grant reads its owner id */
    }
    const Raised starting(m.starting);
    std::map<int, int64_t> start_free;
    for (int c : chosen) start_free[c] = free_on(c);
    auto watch = std::make_unique<StallWatch>("startup", 120000);
    m.room_retry.store(false);
    m.no_room.clear();
    m.no_room_by_pin = false;
    const int s = e->start();
    if (s < 0) {
        watch.reset();
        /* Host memory it can never have right now (never_fits): insufficient memory, NOT
         * unsupported — the verdict is a function of current conditions and the pin state,
         * both of which the operator can change (free memory, or choose the model so the pin
         * moves). unsupported read as permanent to the front's retry logic: a bare 500, where
         * 503 + Retry-After is the honest shape of a refusal that has a remedy. */
        const int st = m.no_room.empty() ? s : RAD_E_NOMEM;
        /* Out of memory while other loads were starting beside it: the room it was granted was
         * someone's in flight, so it starts again rather than fail what is queued for it. */
        const bool beside = st == RAD_E_NOMEM && loads_in_flight_.load() > 1;
        /* Stopped (cancel): it neither starts again nor fails. Decided here, once. */
        const bool stop = stop_here(m);
        const bool retry = (m.room_retry.exchange(false) || beside) && m.room_retries < 20 &&
                           !m.warm.load() && m.no_room.empty() && !stop;
        if (!retry && !m.warm.load() && !stop) e->print_startup_report(s);
        drop_reservation();
        std::map<int, int64_t> held;
        for (int c : chosen) held[c] = dev_owner_bytes(e->owner(), c);
        bool any_engine = false;
        {
            std::lock_guard<std::mutex> lk(mu_);
            m.engine.reset();
            for (const auto& o : models_)
                if (o->engine) { any_engine = true; break; }
        }
        e.reset();
        wait_pages(start_free, held);
        trim_host_caches(/*drop_pinned_pools=*/!any_engine);
        {
            std::lock_guard<std::recursive_mutex> room(room_mu_);
            std::vector<int> empty_cards;
            for (int c : chosen)
                if (card_empty(c, &m)) empty_cards.push_back(c);
            if (!empty_cards.empty()) {
                trim_spares(empty_cards);
                (void)trim_quiet_queues(m, empty_cards, 0, "failed load");
            }
        }
        if (stop) return;
        if (retry) {
            ++m.room_retries;
            RAD_INFO("model %s: its room is held by loads that start after it; it starts again once "
                     "they are in", name.c_str());
            std::this_thread::sleep_for(std::chrono::milliseconds(500));
            if (!stop_here(m) && !g_stop.load()) m.load_again = true;
            return;
        }
        {
            const bool by_pin = !m.no_room.empty() && m.no_room_by_pin;
            fail(m,
                 m.no_room.empty() ? std::string("startup failed with ") + rad_strerror(st) + " (see the log)"
                                   : std::exchange(m.no_room, {}),
                 by_pin ? "pinned_conflict" : load_code(st));
        }
        return;
    }
    m.room_retries = 0;
    if (m.cancel.load() == kCancelAlways) {
        std::map<int, int64_t> card_charge;
        int64_t charge = 0;
        for (int c : chosen) {
            const int64_t held = std::max<int64_t>(dev_owner_bytes(e->owner(), c),
                                                   m.broker ? m.claim : 0);
            card_charge.emplace(c, held);
            charge = std::max(charge, held);
        }
        {
            std::lock_guard<std::mutex> lk(mu_);
            m.cards = chosen;
            m.charge = charge;
            m.card_charge = std::move(card_charge);
        }
        drop_reservation();
        return;
    }
    {
        int64_t cap = 0;
        {
            std::lock_guard<std::mutex> lk(mu_);
            cap = m.max_in_flight_override > 0 ? m.max_in_flight_override : fc_.max_in_flight;
        }
        if (cap > 0 && e->max_seqs() > 0)
            (void)e->set_max_in_flight(std::min<int64_t>(cap, e->max_seqs()));
    }
    Engine* raw = e.get();
    m.ended = std::make_shared<std::atomic<bool>>(false);
    m.serve = std::thread([raw, done = m.ended, w = std::move(watch)]() mutable {
        const int rc = raw->serve(std::move(w));
        if (rc < 0 && !raw->startup_report_printed()) raw->print_startup_report(rc);
        done->store(true);
    });
    while (!raw->serving() && !m.ended->load() && !g_stop.load())
        std::this_thread::sleep_for(std::chrono::milliseconds(20));
    drop_reservation();
    if (!raw->serving()) {
        e->request_stop(0);
        if (m.serve.joinable()) m.serve.join();
        {
            std::lock_guard<std::mutex> lk(mu_);
            m.engine.reset();
        }
        e.reset();
        front_.detach(name, 0);
        if (stop_here(m)) return;
        fail(m, "it stopped before it served (see the log)", "load_failed");
        return;
    }
    /* What it holds on each card: everything its engine allocated, never below the grant. */
    std::map<int, int64_t> card_charge;
    int64_t charge = 0;
    for (int c : chosen) {
        const int64_t held = std::max<int64_t>(dev_owner_bytes(raw->owner(), c),
                                               m.broker ? m.claim : 0);
        card_charge.emplace(c, held);
        charge = std::max(charge, held);
    }
    const double took = secs_since(t0);
    {
        std::lock_guard<std::mutex> lk(mu_);
        m.cards = chosen;
        m.last_cards = chosen;
        m.charge = charge;
        m.card_charge = std::move(card_charge);
        m.load_s = took;
        m.on_ns = rad_mono_ns();
        ++m.loads;
        m.error.clear();
        m.error_code.clear();
        m.resident = true;
        m.parked = false;
        m.out.clear();
        m.seq = ++seq_;
    }
    RAD_INFO("model %s: loaded on card(s) %s in %.1f s, holding %s a card (paging owner %d)", name.c_str(),
             cards_str(chosen).c_str(), took, humanb(m.charge).c_str(), m.engine ? m.engine->owner() : 0);
    {
        bool yielding = false;
        {
            std::lock_guard<std::mutex> lk(mu_);
            for (const auto& op : models_)
                if (op.get() != &m && op->waiting.load(std::memory_order_acquire) &&
                    op->entry.priority >= m.entry.priority) {
                    yielding = true;
                    break;
                }
        }
        if (!yielding)
            for (const std::string& p : group_partners(name, Group::Kind::Together)) demand(p);
    }
}

/* Nothing waits and nothing moves: no request queued for a model, no load, restore or park
 * running, no background write. */
bool Fleet::quiet() {
    if (loads_in_flight_.load() > 0) return false;
    for (auto& mp : models_) {
        const Model& m = *mp;
        if (m.op.load() != kIdle) return false;
        if (m.spilling()) return false;
        const server::Front::Activity a = front_.activity(m.entry.name);
        if (a.waiting > 0) return false;
    }
    return true;
}

/* §8.6: the next model of the warm-up loads while the fleet is quiet. It stops for good once a
 * load would have nowhere to put what it displaces, or once a warm load made something unload. */
void Fleet::warm_tick() {
    {
        std::lock_guard<std::mutex> lk(mu_);
        if (!warming_.empty()) {
            Model* w = find(warming_);
            if (w && w->op.load() != kIdle) return;
            warming_.clear();
        }
        if (warm_.empty()) return;
    }
    int64_t unloads = 0;
    {
        std::lock_guard<std::mutex> lk(mu_);
        for (auto& mp : models_) unloads += mp->unloads;
    }
    auto stop = [&](const std::string& why) {
        RAD_INFO("warm-up: stops: %s", why.c_str());
        std::lock_guard<std::mutex> lk(mu_);
        warm_.clear();
    };
    if (warm_unloads_ >= 0 && unloads > warm_unloads_) return stop("a warm load made another model unload");
    if (!quiet()) return;
    for (;;) {
        std::string name;
        {
            std::lock_guard<std::mutex> lk(mu_);
            if (warm_.empty()) break;
            name = warm_.front();
            warm_.pop_front();
        }
        Model* m = find(name);
        if (!m || m->engine || m->entry.pin) continue;
        /* What it displaces needs no room elsewhere: a parked model's weights leave by an
         * unmap and come back from their container (dev_page_refilled), and its KV cache and
         * transients are dropped. A warm load that still made something unload ends the warm-up
         * above. */
        if (warm_unloads_ < 0) warm_unloads_ = unloads;
        m->warm_uses = front_.activity(name).uses;
        m->warm.store(true);
        size_t left;
        {
            std::lock_guard<std::mutex> lk(mu_);
            left = warm_.size();
        }
        RAD_INFO("warm-up: loading %s (%zu more after it)", name.c_str(), left);
        if (!start_op(*m, kLoad)) {
            m->warm.store(false);
            continue;
        }
        std::lock_guard<std::mutex> lk(mu_);
        warming_ = name;
        return;
    }
    RAD_INFO("warm-up: every model has been loaded once");
}

/* §8.6: a parked model with copies only on the drive gets host memory while the fleet is quiet,
 * the highest priority first, then the most recently used. */
void Fleet::fill_tick() {
    {
        std::lock_guard<std::mutex> lk(mu_);
        if (!warm_.empty() || !warming_.empty()) return;
    }
    if (rad_mono_ns() < fill_wait_ns_.load() || !quiet()) return;
    Model* best = nullptr;
    uint64_t best_used = 0;
    for (auto& mp : models_) {
        Model& m = *mp;
        if (m.op.load() != kIdle || !m.engine || !m.parked || m.filled < 0) continue;
        if (m.spilling()) continue;
        if (dev_page_fillable(m.engine->owner()) <= 0) continue;
        const uint64_t used = front_.activity(m.entry.name).last_used_ns;
        if (!best || m.entry.priority > best->entry.priority ||
            (m.entry.priority == best->entry.priority && used > best_used)) {
            best = &m;
            best_used = used;
        }
    }
    if (best) {
        /* Optional warming commits host mappings and submits copies. Do not start another batch
         * while a response holds any engine: "quiet" above excludes pending lifecycle work,
         * not active serving. A request arriving after this check may overlap the current batch;
         * the next batch waits for it. Demand-driven restore is unaffected. */
        for (const auto& model : models_)
            if (front_.activity(model->entry.name).leases > 0) return;
        (void)start_op(*best, kFill);
    }
}

/* A live restore's rest that found no device memory (an allocation of another model's took it
 * meanwhile) is tried again every few seconds, while the model serves from host memory. */
void Fleet::promote_tick() {
    const uint64_t now = rad_mono_ns();
    for (auto& mp : models_) {
        std::unique_lock<std::recursive_mutex> room(room_mu_, std::try_to_lock);
        if (!room.owns_lock()) return;
        Model& m = *mp;
        if (m.op.load() != kIdle || !m.engine || !m.resident || m.parked) continue;
        if (now - m.promote_ns < 5000000000ull) continue;
        if (m.spilling()) continue;
        if (dev_page_live_bytes(m.engine->owner()) <= 0) continue;
        bool in_place;
        std::vector<int> cards;
        {
            std::lock_guard<std::mutex> lk(mu_);
            in_place = m.in_place;
            cards = m.cards;
        }
        if (in_place && free_room(cards) < kPromoteChunk) continue;
        m.promote_ns = now;
        start_promote(m);
    }
}

/* Once a second. A busy model whose expert slab could grow and finds no free memory on its cards
 * (Engine::expert_flex_wanted) takes room from a neighbour that has been idle a long time: one
 * that may park to host memory, of no higher priority, outside its together group, with no
 * request for at least 30 s and thirty times what its way back costs. A park of only what the
 * slab wants, so the neighbour's next request pays a short restore and takes the room back first
 * (reclaim_flex). A grown slab speeds a tiered model's decode by up to a tenth (two R9700 cards),
 * so the bar is set where the neighbour's restore is rare against that. One neighbour at a time,
 * each asked at most once a minute. */
void Fleet::xflex_tick() {
    const uint64_t now = rad_mono_ns();
    if (now - xflex_ns_ < 1000000000ull) return;
    xflex_ns_ = now;
    if (loads_in_flight_.load() > 0) return;
    for (auto& mp : models_)
        if (mp->op.load() == kYield) return;
    std::unique_lock<std::recursive_mutex> room(room_mu_, std::try_to_lock);
    if (!room.owns_lock()) return;
    for (auto& mp : models_) {
        Model& m = *mp;
        if (m.op.load() != kIdle || !m.engine || m.parked || !m.resident) continue;
        const int64_t w = m.engine->expert_flex_wanted();
        if (w <= 0) continue;
        if (front_.activity(m.entry.name).leases <= 0) continue;
        const std::vector<std::string> partners = group_partners(m.entry.name, Group::Kind::Together);
        /* Card lists change under mu_ on the workers (a load, an unload). */
        std::vector<std::vector<int>> cards(models_.size());
        {
            std::lock_guard<std::mutex> lk(mu_);
            for (size_t i = 0; i < models_.size(); ++i) cards[i] = models_[i]->cards;
        }
        const std::vector<int>& mine = cards[(size_t)(&mp - &models_[0])];
        Model* pick = nullptr;
        double pick_idle = 0;
        for (auto& op : models_) {
            Model& o = *op;
            if (&o == &m || o.op.load() != kIdle || !o.engine || o.parked || !o.resident) continue;
            if (o.entry.pin || o.entry.priority > m.entry.priority) continue;
            if (o.entry.park.ram == ParkSpec::Ram::Never) continue;
            if (std::find(partners.begin(), partners.end(), o.entry.name) != partners.end()) continue;
            if (o.yield_ns && now - o.yield_ns < 60000000000ull) continue;
            bool shared = false;
            for (int c : cards[(size_t)(&op - &models_[0])])
                shared = shared || std::find(mine.begin(), mine.end(), c) != mine.end();
            if (!shared) continue;
            const server::Front::Activity a = front_.activity(o.entry.name);
            if (a.leases > 0 || a.waiting > 0) continue;
            const uint64_t since = std::max(a.last_used_ns, o.on_ns);
            const double idle = since && now > since ? (double)(now - since) * 1e-9 : 0;
            const double back = std::max(o.restore_s, o.trip_s);
            if (idle < std::max(30.0, 30.0 * back)) continue;
            if (!pick || idle > pick_idle) { pick = &o; pick_idle = idle; }
        }
        if (!pick) continue;
        {
            std::lock_guard<std::mutex> lk(mu_);
            pick->yield_want.clear();
            for (int c : pick->cards)
                if (std::find(mine.begin(), mine.end(), c) != mine.end()) pick->yield_want[c] = w;
            pick->yield_for = m.entry.name;
            pick->yield_ns = now;
        }
        if (start_op(*pick, kYield)) return;
    }
}

void Fleet::pool_tick() {
    const uint64_t now = rad_mono_ns();
    if (fc_.virtuals.empty() || now - pool_ns_ < 500ull * 1000 * 1000) return;
    pool_ns_ = now;
    std::vector<CardRoom> all;
    bool have_rooms = false;
    for (const VirtualEntry& v : fc_.virtuals)
        for (const std::string& n : v.members)
            if (Model* m = find(n)) {
                bool check = false;
                {
                    std::lock_guard<std::mutex> lk(mu_);
                    check = (!m->engine || m->parked) && m->op.load() == kIdle;
                }
                if (!check) {
                    front_.set_room(n, false);
                    continue;
                }
                if (!have_rooms) {
                    all = rooms();
                    have_rooms = true;
                }
                front_.set_room(n, room_beside_busy(*m, &all));
            }
}

bool Fleet::room_beside_busy(Model& m, const std::vector<CardRoom>* cached_rooms) {
    int64_t claim = 0;
    std::vector<int> last;
    bool parked = false;
    int parked_owner = -1;
    std::vector<int> parked_cards;
    {
        std::lock_guard<std::mutex> lk(mu_);
        if ((m.engine && !m.parked) || m.op.load() != kIdle) return false;
        claim = m.claim;
        last = m.last_cards;
        if (m.parked && m.engine) {
            parked = true;
            parked_owner = m.engine->owner();
            parked_cards = m.cards;
        }
    }
    const int tp = std::max(m.entry.cfg.tp, 1);
    std::vector<Resident> res = residents(&m);
    for (Resident& r : res) r.keep = r.keep || r.busy;
    keep_partners(m, &res);
    /* An exclusive partner leaves whatever happens: there is no room while one is busy, or at
     * work of its own (absent from the residents). */
    const std::vector<size_t> forced = exclusive_victims(m);
    for (size_t id : forced) {
        bool idle = false;
        for (const Resident& r : res) {
            const std::vector<size_t> ids = unit_ids(r);
            if (std::find(ids.begin(), ids.end(), id) != ids.end()) idle = !r.busy;
        }
        if (!idle) return false;
    }
    const std::vector<CardRoom> owned = cached_rooms ? std::vector<CardRoom>() : rooms();
    const std::vector<CardRoom>& all = cached_rooms ? *cached_rooms : owned;
    if (parked && parked_owner >= 0 && !parked_cards.empty()) {
        const std::map<int, int64_t> need = dev_page_out_bytes(
            parked_owner, m.entry.park.restore == ParkSpec::Restore::Live);
        int64_t need_per_card = 0;
        for (const auto& [c, bytes] : need) need_per_card = std::max(need_per_card, bytes);
        RoomPlan plan;
        std::string why;
        if (plan_room(all, res, (int)parked_cards.size(), need_per_card, m.entry.priority, forced,
                      last, &parked_cards, &plan, &why))
            return true;
    }
    const int64_t guess = first_guess(claim, m.entry.cfg);
    for (const std::vector<int>& grp : group_by_arch(cards_of(m))) {
        std::vector<CardRoom> open;
        for (const CardRoom& c : all)
            if (std::find(grp.begin(), grp.end(), c.card) != grp.end()) open.push_back(c);
        int64_t grp_guess = guess;
        if (claim == 0) {
            if (const int64_t smallest = smallest_card(grp); smallest != INT64_MAX)
                grp_guess = std::min(grp_guess, smallest / 10 * 9);
        }
        RoomPlan plan;
        std::string why;
        if ((int)open.size() >= tp && plan_room(open, res, tp, grp_guess, m.entry.priority, forced,
                                                last, nullptr, &plan, &why))
            return true;
    }
    return false;
}

void Fleet::yield_op(Model& m) {
    std::map<int, int64_t> want;
    std::string who;
    {
        std::lock_guard<std::mutex> lk(mu_);
        want = m.yield_want;
        who = m.yield_for;
    }
    if (!m.engine || m.parked || want.empty()) return;
    /* A park that would cost more than reloading it is not worth a faster slab: it stays. */
    (void)park(m, want, "idle while " + who + "'s experts can use its room");
}

void Fleet::reap() {
    for (auto& mp : models_) {
        Model& m = *mp;
        if (m.op.load() != kIdle) continue;
        std::unique_lock<std::recursive_mutex> room(room_mu_, std::try_to_lock);
        if (!room.owns_lock()) return;
        if (m.op.load() != kIdle || !m.engine || !m.ended || !m.ended->load()) continue;
        int idle = kIdle;
        if (!m.op.compare_exchange_strong(idle, kUnload)) continue;
        if (m.engine && m.ended && m.ended->load()) {
            if (m.serve.joinable()) m.serve.join();
            join_spill(m);   /* the background copy thread holds the engine */
            {
                std::lock_guard<std::mutex> lk(mu_);
                m.engine.reset();
                m.parked = false;
                m.out.clear();
                m.in_place = false;
            }
            front_.detach(m.entry.name, 0);
            fail(m, "it stopped while serving (see the log)", "load_failed");
        }
        m.op.store(kIdle);
    }
}

void Fleet::ttl_tick() {
    const uint64_t now = rad_mono_ns();
    for (auto& mp : models_) {
        std::unique_lock<std::recursive_mutex> room(room_mu_, std::try_to_lock);
        if (!room.owns_lock()) return;
        Model& m = *mp;
        if (m.op.load() != kIdle || !m.engine || m.parked || m.entry.pin || m.entry.ttl_ms <= 0) continue;
        const server::Front::Activity a = front_.activity(m.entry.name);
        if (a.leases > 0 || a.waiting > 0 || !a.last_used_ns ||
            (m.engine && m.engine->background_jobs() > 0)) continue;
        if (now <= a.last_used_ns || now - a.last_used_ns < (uint64_t)m.entry.ttl_ms * 1000000ull) continue;
        /* A together group leaves as one: do not TTL-evict while any loaded partner is still
         * active or within its TTL window. */
        bool partner_kept = false;
        for (const std::string& p : group_partners(m.entry.name, Group::Kind::Together)) {
            Model* pm = find(p);
            if (!pm || pm == &m) continue;
            if (pm->op.load() != kIdle) { partner_kept = true; break; }
            if (!pm->engine || pm->parked) continue;
            if (pm->entry.pin) { partner_kept = true; break; }
            const server::Front::Activity pa = front_.activity(pm->entry.name);
            if (pa.leases > 0 || pa.waiting > 0 || (pm->engine && pm->engine->background_jobs() > 0)) {
                partner_kept = true;
                break;
            }
            if (pm->entry.ttl_ms <= 0 || !pa.last_used_ns || now <= pa.last_used_ns ||
                now - pa.last_used_ns < (uint64_t)pm->entry.ttl_ms * 1000000ull) {
                partner_kept = true;
                break;
            }
        }
        if (partner_kept) continue;
        start_op(m, kEvict);
    }
}

std::string Fleet::check(const std::string& text, const std::string& origin, FleetConfig* out) {
    FleetConfig& nf = *out;
    {
        LogErrors errors;
        if (fleet::parse(text, origin, &nf) != RAD_OK)
            return "the file does not load: " + errors.text();
    }
    if (const std::string u = unsupported(nf); !u.empty())
        return "this build does not act on " + u + " yet";
    {
        LogErrors errors;
        if (check_plugin_options(nf, false) != RAD_OK)
            return errors.text().empty()
                       ? "plugin-options do not match what the plugins declare (see the log)"
                       : "plugin-options do not match what the plugins declare: " + errors.text();
    }
    const Config& a = fc_.models.front().cfg;
    const Config& b = nf.models.front().cfg;
    if (a.host != b.host || a.port != b.port || a.api_key != b.api_key ||
        a.http_threads != b.http_threads || a.cors != b.cors || a.allow_hosts != b.allow_hosts ||
        a.keyless_remote_access != b.keyless_remote_access ||
        a.http_read_timeout_s != b.http_read_timeout_s ||
        a.http_write_timeout_s != b.http_write_timeout_s ||
        a.http_keep_alive_timeout_s != b.http_keep_alive_timeout_s ||
        a.http_max_body_mib != b.http_max_body_mib ||
        a.trusted_proxies != b.trusted_proxies ||
        nf.keepalive_ms != fc_.keepalive_ms ||
        nf.capabilities_cache != fc_.capabilities_cache ||
        nf.cards != fc_.cards)
        return "server: and cards: changes need a restart";
    /* A loaded single-model engine has already split its pools against these reserves. */
    if (nf.card_headroom_mib != fc_.card_headroom_mib)
        return "memory.card-headroom-mib changes need a restart";
    if (nf.host_mib != fc_.host_mib || nf.host_floor_mib != fc_.host_floor_mib ||
        nf.queue_reserve != fc_.queue_reserve)
        return "memory.host-mib, memory.host-floor-mib and memory.queue-reserve changes need a restart";
    for (const ModelEntry& e : nf.models) {
        for (int c : e.cards)
            if (std::find(cards_.begin(), cards_.end(), c) == cards_.end())
                return "models." + e.name + ": cards lists " + std::to_string(c) +
                       ", which is not a usable card here";
        const std::vector<int>& avail = e.cards.empty() ? default_cards() : e.cards;
        if (!avail.empty()) {
            size_t max_same_arch = 0;
            for (const auto& grp : group_by_arch(avail))
                max_same_arch = std::max(max_same_arch, grp.size());
            const int tp = std::max(e.cfg.tp, 1);
            if (tp > (int)max_same_arch) {
                if (tp <= (int)avail.size())
                    return "models." + e.name + ": tp " + std::to_string(tp) + " needs " +
                           std::to_string(tp) + " cards of one GPU family; at most " +
                           std::to_string(max_same_arch) + " share a family among " +
                           cards_str(avail);
                return "models." + e.name + ": tp " + std::to_string(tp) + " needs " +
                       std::to_string(tp) + " cards; " + std::to_string(avail.size()) +
                       " are available";
            }
        }
    }
    for (const auto& [c, mib] : nf.card_headroom_mib)
        if (std::find(cards_.begin(), cards_.end(), c) == cards_.end())
            return "memory.card-headroom-mib names card " + std::to_string(c) +
                   ", which is not a card this fleet uses";
    return {};
}

std::string Fleet::reload() {
    std::string text;
    if (!read_file_bytes(fc_.path, &text))
        return fc_.path + ": cannot read the configuration: " + std::strerror(errno);
    FleetConfig nf;
    if (std::string r = check(text, fc_.path, &nf); !r.empty()) return r;
    if (nf.log_set) log_set_level(nf.log);
    /* Work in flight finishes first, bounded so /admin/reload cannot wedge Fleet::loop() for
     * minutes behind a model waiting on load-timeout for room. */
    const auto wait_t0 = std::chrono::steady_clock::now();
    for (auto& m : models_) {
        while (m->op.load() != kIdle) {
            if (secs_since(wait_t0) > 5.0)
                return "model '" + m->entry.name + "' is busy; retry reload once it finishes";
            std::this_thread::sleep_for(std::chrono::milliseconds(20));
        }
        if (m->worker.joinable()) m->worker.join();
        join_spill(*m);
    }
    std::vector<std::string> keep;
    for (const ModelEntry& e : nf.models) keep.push_back(e.name);
    /* Perform all required unloads before mutating models_, front_, history_, or fc_, so a device
     * memory fence preventing one model's unload leaves fleet and front state completely intact. */
    for (auto& mp : models_) {
        Model& m = *mp;
        if (std::find(keep.begin(), keep.end(), m.entry.name) != keep.end()) continue;
        if (!unload(m, fc_.drain_timeout_ms, "removed from the file"))
            return "model " + m.entry.name + ": device fence prevents removal";
    }
    for (const ModelEntry& e : nf.models) {
        Model* m = find(e.name);
        if (!m) continue;
        const bool reconfigured =
            m->entry.args != e.args || m->entry.cards != e.cards ||
            !same_option_values(m->entry.cfg.plugin_options, e.cfg.plugin_options);
        if (reconfigured && !unload(*m, fc_.drain_timeout_ms, "its configuration changed"))
            return "model " + m->entry.name + ": device fence prevents reconfiguration";
    }
    for (size_t i = 0; i < models_.size();) {
        Model& m = *models_[i];
        if (std::find(keep.begin(), keep.end(), m.entry.name) != keep.end()) { ++i; continue; }
        /* A name the new file turned into a virtual id keeps its Front entry so the virtual
         * registration below flips it in place with no 404 window. */
        if (!std::any_of(nf.virtuals.begin(), nf.virtuals.end(),
                         [&](const VirtualEntry& v) { return v.name == m.entry.name; }))
            front_.remove(m.entry.name);
        history_.forget(m.entry.name);
        RAD_INFO("model %s: removed", m.entry.name.c_str());
        std::lock_guard<std::mutex> lk(mu_);
        models_.erase(models_.begin() + (long)i);
    }
    for (const ModelEntry& e : nf.models) {
        Model* m = find(e.name);
        const bool required = e.preloads(nf.models.size());
        if (!m) {
            auto nm = std::make_unique<Model>();
            nm->entry = e;
            nm->pinned.store(e.pin, std::memory_order_release);
            {
                std::lock_guard<std::mutex> lk(mu_);
                models_.push_back(std::move(nm));
            }
            /* Empty members: a name a reload turned back into a model loses its routing in the
             * same lock hold that registers it -- no request can see it registered but unrouted. */
            front_.add(e.name, e.aliases, nf.load_timeout_ms, required, {},
                       e.cfg.control_vector_slots > 0, e.cfg.max_ctx, false, e.capabilities,
                       e.cfg.lora, e.metadata);
            front_.seed_caps(e.name, caps_cache_.recall(e));
            RAD_INFO("model %s: added", e.name.c_str());
            continue;
        }
        const bool reconfigured =
            m->entry.args != e.args || m->entry.cards != e.cards ||
            !same_option_values(m->entry.cfg.plugin_options, e.cfg.plugin_options);
        if (reconfigured) {
            RAD_INFO("model %s: reconfigured", e.name.c_str());
            std::lock_guard<std::mutex> lk(mu_);
            m->claim = 0;
        }
        std::shared_ptr<Engine> live_eng;
        {
            std::lock_guard<std::mutex> lk(mu_);
            m->entry = e;
            m->pinned.store(e.pin, std::memory_order_release);
            live_eng = m->engine;
        }
        if (live_eng) live_eng->set_front_aliases(e.aliases);
        front_.update(e.name, e.aliases, nf.load_timeout_ms, required,
                      e.cfg.control_vector_slots > 0, e.cfg.max_ctx, e.capabilities, reconfigured,
                      e.cfg.lora, e.metadata);
        front_.seed_caps(e.name, caps_cache_.recall(e));
    }
    /* Virtual ids follow the file: (re)register the ones it names, drop the ones it does not. */
    for (const VirtualEntry& v : nf.virtuals) {
        front_.add(v.name, v.aliases, nf.load_timeout_ms, false, v.members, false, 0, v.balance,
                   {}, {}, v.metadata);
        front_.set_spill(v.name, v.spill);
    }
    for (const VirtualEntry& v : fc_.virtuals)
        if (!std::any_of(nf.virtuals.begin(), nf.virtuals.end(),
                         [&](const VirtualEntry& w) { return w.name == v.name; }) &&
            /* A name the new file turned back into a model keeps its entry: the model loop
             * above re-registered it and cleared its routing. Removing it here would 404 the
             * model the file just described. */
            !std::any_of(nf.models.begin(), nf.models.end(),
                         [&](const ModelEntry& m) { return m.name == v.name; })) {
            front_.remove(v.name, /*abort_waiters=*/true);
            RAD_INFO("virtual id %s: removed", v.name.c_str());
        }
    {
        std::lock_guard<std::mutex> lk(mu_);
        fc_ = std::move(nf);
    }
    publish_view();
    {
        std::lock_guard<std::mutex> lk(mu_);
        for (auto& mp : models_) {
            if (!mp->engine || mp->max_in_flight_override > 0 || mp->engine->max_seqs() <= 0)
                continue;
            const int64_t target = fc_.max_in_flight > 0
                ? std::min<int64_t>(fc_.max_in_flight, mp->engine->max_seqs())
                : mp->engine->max_seqs();
            (void)mp->engine->set_max_in_flight(target);
        }
    }
    dev_stuck_exit_ms.store(fc_.stuck_exit_ms, std::memory_order_relaxed);
    dev_pinned_numa_node.store(fc_.pinned_numa_node, std::memory_order_relaxed);
    sweep_buffers_keep(fc_.keep_sweep_buffers_enabled());
    for (const ModelEntry& e : fc_.models)
        if (e.pin || e.preload == ModelEntry::Preload::Yes) demand(e.name);
    RAD_INFO("reload: %s applied, %zu model(s)", fc_.path.c_str(), fc_.models.size());
    return "";
}

/* The load-wait heartbeat's progress note for `name`: its engine's phase and, once the read's
 * total is known, how much of it is done. A virtual id resolves through the front's member list
 * to the member mid-load. Empty when nothing about the name is loading. */
std::string Fleet::load_progress_text(const std::string& name) {
    std::lock_guard<std::mutex> lk(mu_);
    static const char* const kPhases[] = { "preparing", "reading weights", "starting" };
    std::vector<const Model*> cand;
    if (const Model* m = find(name)) cand.push_back(m);
    if (cand.empty())
        for (const std::string& member : front_.virtual_members(name))
            if (const Model* m = find(member)) cand.push_back(m);
    for (const Model* m : cand) {
        if (!m->engine || m->resident || m->parked) continue;
        const LoadProgress& p = m->engine->load_progress();
        const int phase = p.phase.load();
        std::string s = kPhases[phase >= 0 && phase <= 2 ? phase : 0];
        if (const int64_t total = p.total.load(); total > 0)
            s += " " + humanb(p.read.load()) + " of " + humanb(total);
        return s;
    }
    return {};
}

json Fleet::describe_obj(const std::string& name) {
    std::lock_guard<std::mutex> lk(mu_);
    for (auto& mp : models_) {
        const Model& m = *mp;
        if (m.entry.name != name) continue;
        json j;
        j["priority"] = m.entry.priority;
        j["pinned"] = m.entry.pin;
        j["tp"] = m.entry.cfg.tp;
        if (m.resident || m.parked) {
            j["cards"] = m.cards;
            const int64_t out = m.most_out();
            j["vram_bytes_per_card"] = m.most_on();
            if (m.parked) j["parked_bytes_per_card"] = out;
            if (m.engine && m.resident) {
                j["flex_bytes_per_card"] = m.engine->flex_bytes();
                j["expert_flex_bytes_per_card"] = m.engine->expert_flex_bytes();
            }
        }
        /* What it holds on each card now, whatever its state: its claim and what its cache grew
         * by while it serves (less the weights it reads in place from host memory), what a park
         * left of it on that card, or, while it loads, what it has backed so far. A page that adds
         * these up per card is left with what no model holds. */
        if (m.engine) {
            json by = json::object();
            const int owner = m.engine->owner();
            if (m.resident || m.parked) {
                int64_t live_total = 0;
                json live_by = json::object();
                for (int c : m.cards) {
                    int64_t n = 0;
                    if (m.parked) {
                        const auto it = m.out.find(c);
                        n = m.charge_on(c) - (it == m.out.end() ? 0 : it->second);
                    } else {
                        const int64_t live = dev_page_live_bytes(owner, c);
                        if (live > 0) {
                            live_total += live;
                            live_by[std::to_string(c)] = live;
                        }
                        n = m.charge_on(c) + m.engine->flex_bytes() - (m.in_place ? live : 0);
                    }
                    by[std::to_string(c)] = std::max<int64_t>(n, 0);
                }
                if (m.resident) {
                    j["host_read_bytes"] = live_total;
                    if (!live_by.empty()) j["host_read_bytes_by_card"] = live_by;
                }
            } else {
                for (int c : cards_)
                    if (const int64_t n = dev_owner_bytes(owner, c); n > 0) by[std::to_string(c)] = n;
            }
            if (!by.empty()) j["vram_bytes_by_card"] = by;
        }
        /* An engine neither serving nor parked is loading: how far its start has come. */
        if (m.engine && !m.resident && !m.parked) {
            static const char* const kPhases[] = { "preparing", "reading", "starting" };
            const LoadProgress& p = m.engine->load_progress();
            json lp = { { "phase", kPhases[p.phase.load()] } };
            /* The total before the count: a count read after it is never past it. */
            if (const int64_t total = p.total.load(); total > 0) {
                lp["read_bytes"] = p.read.load();
                lp["total_bytes"] = total;
            }
            j["load_progress"] = lp;
        }
        j["parks"] = m.parks;
        j["restores"] = m.restores;
        if (m.park_s > 0) j["park_seconds"] = m.park_s;
        if (m.restore_s > 0) j["restore_seconds"] = m.restore_s;
        j["loads"] = m.loads;
        j["unloads"] = m.unloads;
        if (m.load_s > 0) j["load_seconds"] = m.load_s;
        if (m.entry.ttl_ms > 0) j["ttl_seconds"] = (double)m.entry.ttl_ms / 1000.0;
        if (!m.error.empty()) {
            j["error"] = m.error;
            j["error_code"] = m.error_code;
        }
        return j;
    }
    return json::object();
}

std::string Fleet::describe(const std::string& name) {
    return describe_obj(name).dump();
}

/* The adapter names a resident model serves from memory. A parked or loading engine serves none
 * through this name: nothing answers a request to a child while the parent is not open. */
std::vector<std::string> Fleet::adapters_of(const std::string& name) {
    std::shared_ptr<Engine> eng;
    {
        std::lock_guard<std::mutex> lk(mu_);
        for (auto& mp : models_)
            if (mp->entry.name == name && mp->resident && mp->engine) {
                eng = mp->engine;
                break;
            }
    }
    return eng ? eng->lora_names() : std::vector<std::string>{};
}

/* What /admin/fleet says beyond describe(), which also feeds every /v1/models card: where the
 * model's bytes are, its file and the policy it was configured with. */
json Fleet::placement(const std::string& name) {
    static const char* const kOps[] = { "", "loading", "restoring", "leaving", "unloading", "filling",
                                        "yielding" };
    std::lock_guard<std::mutex> lk(mu_);
    json j = json::object();
    Model* m = find(name);
    if (!m) return j;
    const ModelEntry& e = m->entry;
    j["file"] = std::filesystem::path(e.cfg.model).filename().string();
    if (!e.aliases.empty()) j["aliases"] = e.aliases;
    /* The operator's own notes, exactly as /v1/models cards carry them: the dashboard is a pure
     * projection of this endpoint, and the naming law (display name primary, canonical id beside
     * it) cannot render from facts the endpoint withholds. Absent entirely when the entry
     * configures none — an empty object would make consumers distinguish noise from nothing. */
    if (!e.metadata.empty())
        if (json md = json::parse(e.metadata, nullptr, false); md.is_object() && !md.empty())
            j["metadata"] = std::move(md);
    if (const int op = m->op.load(); op > 0 && op <= kYield) j["doing"] = kOps[op];
    if (m->waiting.load()) j["waiting_for"] = "accelerator";
    else if (m->waiting_host.load()) j["waiting_for"] = "host memory";
    if (m->in_place) j["in_place"] = true;
    if (m->warm.load()) j["warm"] = true;
    if (m->charge > 0) j["charge_bytes_per_card"] = m->charge;
    if (m->engine) {
        int64_t dev = 0, host = 0;
        dev_page_stats(m->engine->owner(), &dev, &host);
        j["host_bytes"] = host;
        /* What it pins beside its copies while it has an engine: its host pools, its tables in
         * host memory and its prefix cache's host tier. */
        j["host_pinned_bytes"] = m->engine->host_pinned_bytes();
        if (m->engine->max_seqs() > 0) {
            j["max_in_flight"] = m->engine->max_in_flight();
            j["max_num_seqs"]  = m->engine->max_seqs();
        }
        if (m->parked) j["drive_bytes"] = dev_page_fillable(m->engine->owner());
    } else if (e.cfg.max_seqs > 0) {
        const int64_t cap = m->max_in_flight_override > 0 ? m->max_in_flight_override
                                                          : view().max_in_flight;
        j["max_in_flight"] = cap > 0 ? std::min<int64_t>(cap, e.cfg.max_seqs) : e.cfg.max_seqs;
        j["max_num_seqs"]  = e.cfg.max_seqs;
    }
    j["park"] = {
        { "ram", e.park.ram == ParkSpec::Ram::Required ? "required"
                 : e.park.ram == ParkSpec::Ram::Never  ? "never" : "allowed" },
        { "restore", e.park.restore == ParkSpec::Restore::Full ? "full"
                     : e.park.restore == ParkSpec::Restore::Live ? "live" : "auto" },
        { "vram", e.park.vram == ParkSpec::Vram::Statics ? "statics"
                  : e.park.vram == ParkSpec::Vram::Mib   ? "mib" : "none" }
    };
    return j;
}

std::string Fleet::metrics() {
    std::string o;
    /* Read before mu_ is taken: the Front calls demand() under its own lock. */
    std::vector<std::pair<std::string, server::Front::Activity>> act;
    for (const std::string& name : front_.names()) act.emplace_back(name, front_.activity(name));
    o += "# HELP radiance_fleet_wait_seconds How long requests waited for their model to open (a "
         "load or a restore; 0 when it was open).\n# TYPE radiance_fleet_wait_seconds histogram\n";
    for (const auto& [name, a] : act) {
        const std::string lbl = "model=\"" + server::esc_label(name) + "\"";
        for (size_t k = 0; k < server::Front::kWaitLe.size(); ++k)
            o += "radiance_fleet_wait_seconds_bucket{" + lbl + ",le=\"" +
                 fmt("%g", server::Front::kWaitLe[k]) + "\"} " + std::to_string(a.wait_le[k]) + "\n";
        o += "radiance_fleet_wait_seconds_bucket{" + lbl + ",le=\"+Inf\"} " + std::to_string(a.waits) + "\n";
        o += "radiance_fleet_wait_seconds_sum{" + lbl + "} " + fmt("%.3f", a.wait_s) + "\n";
        o += "radiance_fleet_wait_seconds_count{" + lbl + "} " + std::to_string(a.waits) + "\n";
    }
    std::lock_guard<std::mutex> lk(mu_);
    auto family = [&](const char* name, const char* type, const char* help,
                      const std::function<std::string(const Model&)>& v) {
        o += std::string("# HELP ") + name + " " + help + "\n# TYPE " + name + " " + type + "\n";
        for (auto& m : models_)
            o += std::string(name) + "{model=\"" + server::esc_label(m->entry.name) + "\"} " +
                 v(*m) + "\n";
    };
    family("radiance_fleet_model_resident", "gauge", "Whether the model is serving (1) or not (0).",
           [](const Model& m) { return std::string(m.resident ? "1" : "0"); });
    family("radiance_fleet_model_parked", "gauge", "Whether the model is parked, in part or whole (1) or not (0).",
           [](const Model& m) { return std::string(m.parked ? "1" : "0"); });
    family("radiance_fleet_restore_seconds", "gauge", "How long the model's last return from parking took.",
           [](const Model& m) { return std::to_string(m.restore_s); });
    family("radiance_fleet_loads_total", "counter", "Loads of the model since the process started.",
           [](const Model& m) { return std::to_string(m.loads); });
    family("radiance_fleet_unloads_total", "counter", "Unloads of the model since the process started.",
           [](const Model& m) { return std::to_string(m.unloads); });
    family("radiance_fleet_parks_total", "counter", "Parks of the model, in part or whole.",
           [](const Model& m) { return std::to_string(m.parks); });
    family("radiance_fleet_load_failures_total", "counter", "Failed loads of the model.",
           [](const Model& m) { return std::to_string(m.failures); });
    family("radiance_fleet_load_seconds", "gauge", "How long the model's last load took.",
           [](const Model& m) { return std::to_string(m.load_s); });
    family("radiance_fleet_vram_bytes", "gauge", "VRAM the model holds on each of its cards.",
           [](const Model& m) {
               if (!m.resident && !m.parked) return std::string("0");
               return std::to_string(m.most_on());
           });
    family("radiance_fleet_host_read_bytes", "gauge",
           "Bytes of the model's weights currently read from host memory in place.",
           [](const Model& m) {
               if (!m.engine || !m.resident) return std::string("0");
               return std::to_string(std::max<int64_t>(dev_page_live_bytes(m.engine->owner()), 0));
           });
    return o;
}

/* The history's sampler (server/history.h): once a second the fleet's status and the /stats of
 * every open model, read in-process as a dashboard read, which is not a use of the model. On its
 * own thread, so a load or a restore the scheduler is busy with leaves no hole in the charts.
 * While a page is being watched (it asked within the last three seconds) the same two are read
 * and kept five times a second, so its charts move as its tables do; unwatched, a row a second.
 * A model seen open for the first time since it closed gets a row at once, so one that came,
 * answered and left between two seconds still has its figures. */
void Fleet::history_loop() {
    /* At the ordinary priority, although about a millisecond of work a second would not be missed
     * at the lowest: a sample holds the front's lock for an instant, and a thread the kernel may
     * leave waiting for a core while it holds that lock would hold up every request's admission. */
    (void)pthread_setname_np(pthread_self(), "rad-history");
    using clock = std::chrono::steady_clock;
    auto next_row = clock::now();
    auto next_idle_probe = clock::now();
    std::set<std::string> open;   /* the models that had a row since they last opened */
    /* The adapter children sampled under each model's name, so that their series close with the
     * model and a child no longer served is dropped. */
    std::map<std::string, std::set<std::string>> kids;
    bool session_logged = false;
    std::map<std::string, std::string> prev_state;
    std::map<std::string, double> last_accept;
    std::map<std::string, double> last_tok_step;
    std::map<std::string, double> last_exp_hit;
    json last_fleet;
    auto next_hb = clock::now() + std::chrono::seconds(std::max(15, telemetry_.sample_interval_s()));
    while (!g_stop.load() && !front_.stopping()) {
        const double t = std::chrono::duration<double>(std::chrono::system_clock::now().time_since_epoch()).count();
        const bool watched = history_.watched(3.0);
        const bool due = clock::now() >= next_row;
        const bool row = due || watched;
        const std::vector<server::Front::ModelView> views = front_.snapshot();
        std::set<std::string> virtual_ids;
        for (const auto& mv : views)
            if (mv.virtual_id) virtual_ids.insert(mv.name);
        if (row) {
            /* Five rows a second while watched, but idle cards are probed at most once a second. */
            const auto now = clock::now();
            bool probe_idle = false;
            if (now >= next_idle_probe) {
                probe_idle = true;
                next_idle_probe = now + std::chrono::seconds(1);
            }
            const json f = status(probe_idle, &views);
            last_fleet = f;
            history_.fleet_sample(f, t, f.dump());
            if (!session_logged) {
                session_logged = true;
                json hw = { { "models_configured", 0 } };
                if (f.contains("models") && f["models"].is_array()) {
                    int cnt = 0;
                    for (const json& m : f["models"])
                        if (!(m.contains("adapter") && m["adapter"].is_boolean() && m["adapter"].get<bool>()))
                            ++cnt;
                    hw["models_configured"] = cnt;
                }
                if (f.contains("cards") && f["cards"].is_array() && !f["cards"].empty()) {
                    const json& c0 = f["cards"][0];
                    if (c0.contains("name")) hw["gpu_name"] = c0["name"];
                    if (c0.contains("vram_bytes")) hw["vram_total_bytes"] = c0["vram_bytes"];
                }
                if (!card_arch_.empty()) hw["gpu_arch"] = card_arch_.begin()->second;
                const long pages = sysconf(_SC_PHYS_PAGES), page = sysconf(_SC_PAGE_SIZE);
                if (pages > 0 && page > 0) hw["host_ram_total_bytes"] = (int64_t)pages * (int64_t)page;
                telemetry_.record_session_start(RAD_VERSION, hw);
            }
            if (f.contains("models") && f["models"].is_array()) {
                for (const json& m : f["models"]) {
                    if (!m.contains("id") || !m["id"].is_string() ||
                        !m.contains("state") || !m["state"].is_string())
                        continue;
                    if (m.contains("adapter") && m["adapter"].is_boolean() && m["adapter"].get<bool>())
                        continue;
                    const std::string mid = m["id"].get<std::string>();
                    if (virtual_ids.count(mid)) continue;
                    const std::string st = m["state"].get<std::string>();
                    auto it = prev_state.find(mid);
                    if (it == prev_state.end()) {
                        prev_state[mid] = st;
                        if (st != "cold") {
                            const double ls = m.contains("load_seconds") && m["load_seconds"].is_number()
                                ? m["load_seconds"].get<double>() : 0.0;
                            const int64_t vb = m.contains("vram_bytes_per_card") && m["vram_bytes_per_card"].is_number()
                                ? m["vram_bytes_per_card"].get<int64_t>() : 0;
                            const std::string err = m.contains("error") && m["error"].is_string()
                                ? m["error"].get<std::string>() : "";
                            telemetry_.record_lifecycle(mid, "cold", st, ls, vb, err);
                        }
                    } else if (it->second != st) {
                        const std::string old_s = it->second;
                        it->second = st;
                        const double ls = m.contains("load_seconds") && m["load_seconds"].is_number()
                            ? m["load_seconds"].get<double>() : 0.0;
                        const int64_t vb = m.contains("vram_bytes_per_card") && m["vram_bytes_per_card"].is_number()
                            ? m["vram_bytes_per_card"].get<int64_t>() : 0;
                        const std::string err = m.contains("error") && m["error"].is_string()
                            ? m["error"].get<std::string>() : "";
                        telemetry_.record_lifecycle(mid, old_s, st, ls, vb, err);
                    }
                }
            }
        }
        for (const auto& mv : views) {
            const std::string& n = mv.name;
            /* A virtual id owns no engine and no stats: its member is sampled under its own
             * name already, and a second copy of those numbers would only double the charts. */
            if (mv.virtual_id) continue;
            const bool is_open = mv.activity.state == server::Front::State::Open;
            if (!is_open) {
                if (open.erase(n) || row) {
                    history_.model_closed(n);
                    for (const std::string& c : kids[n]) history_.model_closed(c);
                }
                continue;
            }
            const bool first = !open.count(n);
            if (!row && !first) continue;
            std::string body = front_.peek(n, "/stats");
            if (body.empty()) continue;
            const json s = json::parse(body, nullptr, false);
            if (!s.is_object()) continue;
            if (s.contains("draft_positions") && s["draft_positions"].is_array()) {
                double reached = 0.0, accepted = 0.0;
                for (const json& dp : s["draft_positions"]) {
                    if (dp.is_object()) {
                        if (dp.contains("reached") && dp["reached"].is_number()) reached += dp["reached"].get<double>();
                        if (dp.contains("accepted") && dp["accepted"].is_number()) accepted += dp["accepted"].get<double>();
                    }
                }
                if (reached > 0.0) last_accept[n] = accepted / reached;
                if (reached > 0.0 && s.contains("steps_decode") && s["steps_decode"].is_number()) {
                    const double ds = s["steps_decode"].get<double>();
                    if (ds > 0.0) last_tok_step[n] = 1.0 + accepted / ds;
                }
            }
            if (s.contains("experts") && s["experts"].is_object()) {
                const json& ex = s["experts"];
                if (ex.contains("routed") && ex["routed"].is_number() &&
                    ex.contains("routed_res") && ex["routed_res"].is_number()) {
                    const double rt = ex["routed"].get<double>();
                    if (rt > 0.0) last_exp_hit[n] = ex["routed_res"].get<double>() / rt;
                }
            }
            /* status() lists each adapter of this model as a child; a child owns no engine, and
             * the parent's stats are exactly what a request to the child runs on -- the same
             * tokens, the same queue, the same seconds. Sample the child under its own name with
             * the parent's body so the child's charts draw what its name actually drives. */
            std::set<std::string> now;
            for (const std::string& a : adapters_of(n)) now.insert(n + ":" + a);
            for (const std::string& c : kids[n])
                if (!now.count(c)) history_.forget(c);
            for (const std::string& c : now) history_.model_sample(c, s, t, body);
            kids[n] = std::move(now);
            history_.model_sample(n, s, t, std::move(body));
            open.insert(n);
        }
        /* Drain newly completed requests into local alpha-tester telemetry (zero hot-path locks). */
        auto done_reqs = history_.take_finished_requests();
        if (!done_reqs.empty()) {
            std::map<std::string, int64_t> max_ctx_by_model;
            {
                std::lock_guard<std::mutex> lk(mu_);
                for (const ModelEntry& e : fc_.models) max_ctx_by_model[e.name] = e.cfg.max_ctx;
            }
            int64_t vram_total = 0, vram_free = 0;
            double gpu_temp = -1.0, gpu_power = -1.0;
            if (last_fleet.contains("cards") && last_fleet["cards"].is_array() && !last_fleet["cards"].empty()) {
                const json& c0 = last_fleet["cards"][0];
                if (c0.contains("vram_bytes") && c0["vram_bytes"].is_number()) vram_total = c0["vram_bytes"].get<int64_t>();
                if (c0.contains("free_bytes") && c0["free_bytes"].is_number()) vram_free = c0["free_bytes"].get<int64_t>();
                if (c0.contains("temp_c") && c0["temp_c"].is_number()) gpu_temp = c0["temp_c"].get<double>();
                if (c0.contains("power_w") && c0["power_w"].is_number()) gpu_power = c0["power_w"].get<double>();
            }
            for (const json& rq : done_reqs) {
                const std::string mid = rq.contains("model") && rq["model"].is_string()
                    ? rq["model"].get<std::string>() : "";
                if (mid.empty()) continue;
                const int64_t pt = rq.contains("prompt") && rq["prompt"].is_number() ? (int64_t)rq["prompt"].get<double>() : 0;
                const int64_t ct = rq.contains("cached") && rq["cached"].is_number() ? (int64_t)rq["cached"].get<double>() : 0;
                const int64_t ot = rq.contains("out") && rq["out"].is_number() ? (int64_t)rq["out"].get<double>() : 0;
                const int64_t ctx = rq.contains("ctx") && rq["ctx"].is_number() ? (int64_t)rq["ctx"].get<double>() : 0;
                const int64_t mctx = max_ctx_by_model.count(mid) ? max_ctx_by_model[mid] : 0;
                json ev = {
                    { "prompt_tokens", pt },
                    { "cached_tokens", ct },
                    { "output_tokens", ot },
                    { "ctx_tokens", ctx },
                    { "max_ctx", mctx },
                };
                if (mctx > 0 && ctx >= 0)
                    ev["ctx_util_pct"] = std::round(10000.0 * (double)ctx / (double)mctx) / 100.0;
                if (rq.contains("ttft") && rq["ttft"].is_number()) ev["ttft_s"] = rq["ttft"].get<double>();
                if (rq.contains("pf") && rq["pf"].is_number()) ev["prefill_tps"] = rq["pf"].get<double>();
                if (rq.contains("tps") && rq["tps"].is_number()) ev["decode_tps"] = rq["tps"].get<double>();
                /* Prefix-stability divergence facts: with these, offline analysis can separate
                 * healthy appends from rewrites (hit_cont > 0), locate divergence depth, and
                 * link conversation turns by chained-hash identity without any content. */
                if (rq.contains("hit_linear") && rq["hit_linear"].is_number()) ev["hit_linear"] = rq["hit_linear"];
                if (rq.contains("hit_attn") && rq["hit_attn"].is_number()) ev["hit_attn"] = rq["hit_attn"];
                if (rq.contains("hit_tip") && rq["hit_tip"].is_string()) ev["hit_tip"] = rq["hit_tip"];
                if (rq.contains("hit_end") && rq["hit_end"].is_string()) ev["hit_end"] = rq["hit_end"];
                if (rq.contains("hit_cont") && rq["hit_cont"].is_number()) ev["hit_cont"] = rq["hit_cont"];
                if (last_accept.count(mid)) ev["draft_accept_rate"] = std::round(last_accept[mid] * 10000.0) / 10000.0;
                if (last_tok_step.count(mid)) ev["tok_per_step"] = std::round(last_tok_step[mid] * 100.0) / 100.0;
                if (last_exp_hit.count(mid)) ev["exp_hit_rate"] = std::round(last_exp_hit[mid] * 10000.0) / 10000.0;
                if (vram_total > 0 && vram_free >= 0) {
                    ev["vram_used_bytes"] = std::max<int64_t>(0, vram_total - vram_free);
                    ev["vram_free_bytes"] = vram_free;
                }
                if (gpu_temp >= 0.0) ev["gpu_temp_c"] = gpu_temp;
                if (gpu_power >= 0.0) ev["gpu_power_w"] = gpu_power;
                telemetry_.record_request(mid, ev);
            }
        }
        if (clock::now() >= next_hb) {
            const int iv = std::max(15, telemetry_.sample_interval_s());
            const bool any_open = !open.empty();
            next_hb = clock::now() + std::chrono::seconds(any_open ? iv : iv * 5);
            if (last_fleet.is_object()) {
                json hb = { { "uptime_s", last_fleet.value("uptime_s", 0.0) } };
                json res = json::array();
                for (const std::string& r : open) res.push_back(r);
                hb["resident"] = std::move(res);
                if (last_fleet.contains("cards") && last_fleet["cards"].is_array() && !last_fleet["cards"].empty()) {
                    const json& c0 = last_fleet["cards"][0];
                    if (c0.contains("busy")) hb["gpu_busy"] = c0["busy"];
                    if (c0.contains("temp_c")) hb["gpu_temp_c"] = c0["temp_c"];
                    if (c0.contains("power_w")) hb["gpu_power_w"] = c0["power_w"];
                    if (c0.contains("sclk_mhz")) hb["sclk_mhz"] = c0["sclk_mhz"];
                    if (c0.contains("mclk_mhz")) hb["mclk_mhz"] = c0["mclk_mhz"];
                    if (c0.contains("vram_bytes") && c0.contains("free_bytes") &&
                        c0["vram_bytes"].is_number() && c0["free_bytes"].is_number()) {
                        hb["vram_used_bytes"] = std::max<int64_t>(0, c0["vram_bytes"].get<int64_t>() - c0["free_bytes"].get<int64_t>());
                        hb["vram_free_bytes"] = c0["free_bytes"].get<int64_t>();
                    }
                }
                if (last_fleet.contains("host") && last_fleet["host"].is_object()) {
                    const json& h = last_fleet["host"];
                    if (h.contains("held_bytes")) hb["host_held_bytes"] = h["held_bytes"];
                    if (h.contains("budget_bytes")) hb["host_budget_bytes"] = h["budget_bytes"];
                }
                telemetry_.record_heartbeat(hb);
            }
        }
        if (due) {
            next_row += std::chrono::seconds(1);
            /* After a stall the next row is a second from now, not a burst to catch up. */
            if (clock::now() > next_row) next_row = clock::now() + std::chrono::seconds(1);
        }
        const auto tick = clock::now() + std::chrono::milliseconds(200);
        while (clock::now() < std::min(tick, next_row) && !g_stop.load() && !front_.stopping())
            std::this_thread::sleep_for(std::chrono::milliseconds(20));
    }
}

/* What /admin/fleet answers: every model with its state, bytes and policy, every card with its
 * telemetry, the groups, the host budget and the warm-up queue. */
/* The mesh session book, minimized for the fleet view (privacy posture 2026-12-18 — see
 * the call-site comment history): counts and timing cross, the attested pin only as its
 * 8-char pinprint, the protocol peer-hint deliberately not forwarded, no IPs or paths.
 * An absent or unreadable book is an empty object — the caller omits the field, same as
 * the orphan ledger: fields appear when there is something to say. */
static json mesh_sessions_book() {
    /* Cached by path + mtime + size: every 5 Hz status sample used to read and parse the file
     * from disk even when empyrean-mesh had not written it. */
    struct BookCache {
        std::mutex mu;
        std::string path;
        std::filesystem::file_time_type mtime{};
        std::uintmax_t size = 0;
        bool ok = false;
        json value = json::object();
    };
    static BookCache cache;
    namespace fs = std::filesystem;
    std::string book;
    if (const char* xdg = ::getenv("XDG_CONFIG_HOME"); xdg && *xdg) book = std::string(xdg) + "/empyrean/mesh/tunnel-sessions.json";
    else if (const char* home = ::getenv("HOME"); home && *home) book = std::string(home) + "/.config/empyrean/mesh/tunnel-sessions.json";
    if (book.empty()) return json::object();
    std::error_code ec;
    const auto mtime = fs::last_write_time(book, ec);
    if (ec) {
        std::lock_guard<std::mutex> lk(cache.mu);
        cache.ok = false;
        cache.value = json::object();
        return json::object();
    }
    const std::uintmax_t size = fs::file_size(book, ec);
    if (ec) return json::object();
    {
        std::lock_guard<std::mutex> lk(cache.mu);
        if (cache.ok && cache.path == book && cache.mtime == mtime && cache.size == size)
            return cache.value;
    }
    std::ifstream bf(book);
    if (!bf.good()) return json::object();
    std::stringstream ss;
    ss << bf.rdbuf();
    json bj = json::parse(ss.str(), nullptr, false);
    json ms = json::object();
    if (!bj.is_discarded() && bj.is_object()) {
        if (bj.contains("total")) ms["total"] = bj["total"];
        if (bj.contains("active")) ms["active"] = bj["active"];
        if (bj.contains("last_established_unix")) ms["last_established_unix"] = bj["last_established_unix"];
        if (bj.contains("last_attested_pin") && bj["last_attested_pin"].is_string()) {
            std::string pin = bj["last_attested_pin"].get<std::string>();
            if (pin.size() > 8) pin.resize(8);
            if (!pin.empty()) ms["last_attested_pinprint"] = pin;
        }
    }
    {
        std::lock_guard<std::mutex> lk(cache.mu);
        cache.path = book;
        cache.mtime = mtime;
        cache.size = size;
        cache.ok = true;
        cache.value = ms;
    }
    return ms;
}

json Fleet::status(bool probe_idle_cards, const std::vector<server::Front::ModelView>* views_in) {
    json models = json::array();
    const std::vector<server::Front::ModelView> views_local =
        views_in ? std::vector<server::Front::ModelView>() : front_.snapshot();
    const std::vector<server::Front::ModelView>& views = views_in ? *views_in : views_local;
    for (const auto& mv : views) {
        const std::string& n = mv.name;
        json j = describe_obj(n);
        if (!j.is_object()) j = json::object();
        const server::Front::Activity& a = mv.activity;
        j["id"] = n;
        j["state"] = server::Front::state_name(a.state);
        /* A load refused by policy rather than breakage — the exclusive group's chosen resident
         * holds the pin, or the host is short right now — leaves a healthy model cold, not
         * failed. The card still carries the refusal in its error fields; the retry window and
         * the waiters' refusal read the front's raw state, which this only renders. */
        if (a.state == server::Front::State::Failed) {
            const std::string ec = j.value("error_code", "");
            if (ec == "pinned_conflict" || ec == "insufficient_memory") j["state"] = "cold";
        }
        j["in_flight"] = a.leases;
        j["waiting"] = a.waiting;
        j.update(placement(n));
        /* A model that is not serving and waits for room is shown as waiting, whatever it was
         * doing when the wait began (a load, a return from its park). */
        if (j.contains("waiting_for") && a.state != server::Front::State::Open) j["state"] = "waiting";
        if (!mv.capabilities.empty()) j["capabilities"] = json::parse(mv.capabilities, nullptr, false);
        models.push_back(j);
        /* Runtime LoRA: an adapter is a model as far as choosing one goes, and /v1/models lists
         * each as a child under `base:adapter` (server.cpp). The fleet view must say the same,
         * or a view built on it is blind to what this machine answers to. A child owns nothing:
         * no cards, no bytes, no policy of its own. Its state is the parent's, because the parent
         * is what serves it; its in-flight count is its own -- the leases taken under its name
         * (Front::adapter_leases) -- so a view can tell which adapter is running. A request for
         * the base names no adapter and lights up no child, and one adapter's traffic never
         * lights up another's. Its waiting is the parent's queue: while the parent is not open
         * nothing reaches any child. */
        for (const std::string& adname : adapters_of(n)) {
            json ad;
            ad["id"]        = n + ":" + adname;
            ad["parent"]    = n;
            ad["adapter"]   = true;
            ad["state"]     = j["state"];
            const auto ait = mv.adapter_leases.find(adname);
            ad["in_flight"] = ait == mv.adapter_leases.end() ? (int64_t)0 : ait->second;
            ad["waiting"]   = j["waiting"];
            models.push_back(std::move(ad));
        }
    }
    json cards = json::array();
    for (int c : cards_) {
        const bool suspended = card_suspended(c);
        const bool empty = card_empty(c, nullptr);
        const bool skip_probe = suspended || (!probe_idle_cards && empty);
        json o = { { "card", c } };
        if (skip_probe) {
            const auto vit = card_vram_.find(c);
            const int64_t total = vit != card_vram_.end() ? vit->second : 0;
            o["free_bytes"] = total;
            if (total > 0) o["vram_bytes"] = total;
            if (const auto nit = card_name_.find(c); nit != card_name_.end() && !nit->second.empty())
                o["name"] = nit->second;
            if (suspended) {
                o["suspended"] = true;
                o["busy"] = 0.0;
            }
        } else {
            RadDeviceProps p{};
            const bool known = rad_dev_props(c, &p) == RAD_OK;
            o["free_bytes"] = known ? p.vram_free : 0;
            if (known) {
                o["vram_bytes"] = p.vram_bytes;
                o["name"] = p.name;
            }
        }
        int q_open = 0, q_idle = 0;
        dev_stream_counts(c, &q_open, &q_idle);
        o["queues"] = q_open;
        o["queues_idle"] = q_idle;
        o["queue_bytes"] = (int64_t)q_open * kQueueBytes;
        if (!skip_probe) card_telemetry(c, o);
        cards.push_back(std::move(o));
    }
    const View v = view();
    json groups = json::array();
    for (const Group& g : v.groups)
        groups.push_back({ { "name", g.name },
                           { "kind", g.kind == Group::Kind::Together ? "together" : "exclusive" },
                           { "members", g.members } });
    /* `held_bytes` is all the process pins now (pools, tables, cache tiers, snapshot stores and
     * the copies), without what loads in flight have reserved: a load's pools are in its
     * reservation and, as it pins them, in the total as well, so the ledger's own figure reads a
     * load's pools twice until it ends. `copies_bytes` is the parked and kept copies alone. */
    json host = { { "budget_bytes", host_budget_ }, { "copies_bytes", dev_page_host_bytes() },
                  { "held_bytes", host_held() - host_reserve_.load() } };
    if (!v.disk_tier.empty()) host["disk_tier"] = v.disk_tier;
    json warm = json::object();
    {
        std::lock_guard<std::mutex> lk(mu_);
        warm["queued"] = warm_.size();
        warm["loading"] = warming_.empty() ? json() : json(warming_);
        int64_t fill = 0;
        for (auto& m : models_)
            if (m->engine && m->parked && m->filled >= 0) fill += dev_page_fillable(m->engine->owner());
        warm["drive_only_bytes"] = fill;
    }
    json out{ { "version", RAD_VERSION }, { "uptime_s", secs_since(started_) }, { "models", models },
              { "cards", cards }, { "groups", groups }, { "host", host }, { "warm_up", warm } };
    /* rad-memory integration (--memory-url): the static truth an operator needs in the fleet
     * view -- whether chat requests are being memory-augmented at all, and where. The live
     * archive figures (entries, namespaces, compaction) are the sidecar's own /memory/status,
     * deliberately not proxied here: the fleet answers from what it knows, not by calling out. */
    const std::string& mu = fc_.models.front().cfg.memory_url;
    out["memory"] = json{ { "configured", !mu.empty() } };
    if (!mu.empty()) out["memory"]["url"] = mu;
    /* Mesh session book (-- written by empyrean-mesh, read here): the fleet view answers
     * whether post-quantum tunnel sessions are happening, so the dashboard can show the
     * aegis pulse the TUI already has. The minimization is the helper's contract. */
    {
        json ms = mesh_sessions_book();
        if (!ms.empty()) out["mesh_sessions"] = std::move(ms);
    }
    /* The leak ledger: device bytes still held by engines that no longer exist. Zero in health,
     * so the field appears only when there is something to say — memory a failed teardown left
     * behind, attributed by owner id (the load logs name the model each owner was). */
    const std::map<int, int64_t> orphans = dev_orphan_bytes((int64_t)16 << 20);
    if (!orphans.empty()) {
        json oo = json::object();
        int64_t sum = 0;
        for (const auto& kv : orphans) {
            oo[std::to_string(kv.first)] = kv.second;
            sum += kv.second;
        }
        out["orphaned_device_bytes"] = sum;
        out["orphaned_by_owner"] = oo;
    }
    return out;
}

/* /admin/memory's answer cache. The memoizer owns its locking: reads under the mutex, the fetch
 * outside it (never hold a lock across a network call), the write-back under it again. At most
 * one fetch per 15 s fleet-wide; the last good answer is served stale when the sidecar cannot be
 * reached, so the route neither probes per dashboard poll nor blinds the operator because memory
 * stopped. File scope, not lambda scope: a static local inside a lambda compiles to a malformed
 * empty-named undefined symbol with this toolchain (the fleet_guard_test link failure of
 * 2026-12-17), and the cache is the process's one fleet answering one sidecar anyway. */
struct MemoryStatusMemo {
    std::mutex mu;
    json body;
    std::string url;          /* the cache is this sidecar's; a reload naming another resets it */
    int64_t attempt_at = 0;   /* last fetch try, success or not -- the re-dial rate limit */
    int64_t content_at = 0;   /* last success -- what `stale` measures */
    bool have = false;
    bool last_ok = false;
};

MemoryStatusMemo& memory_status_memo() {
    static MemoryStatusMemo memo;
    return memo;
}

/* The access view's reach vocabulary, pure of anything but the bind host: loopback is this
 * box only, network is a wildcard bind (every interface), interface is one specific
 * non-loopback address the operator named. */
static bool access_host_wildcard(const std::string& host) {
    return host == "0.0.0.0" || host == "::" || host.empty();
}

static const char* access_reach(const std::string& host) {
    if (access_host_wildcard(host)) return "network";
    in_addr v4{};
    if (inet_pton(AF_INET, host.c_str(), &v4) == 1)
        return (ntohl(v4.s_addr) >> 24) == 127 ? "loopback" : "interface";
    if (host == "::1" || host == "localhost") return "loopback";
    return "interface";
}

bool Fleet::operator_ok(const server::HttpRequest& q) const {
    /* The keyed world: only an operator-scope credential (or the in-process dispatch, which
     * the socket never produces) answers admin routes. A service key authenticates inference
     * and nothing else — that is the scope model's entire point. */
    const bool keyed = !op_.api_key.empty() || (keyring_ && keyring_->size() > 0);
    if (keyed)
        return q.auth_scope == server::KeyScope::operator_ || q.raw_peer.empty();
    return server::local_operator(q, op_.host, op_.allow_hosts, op_.keyless_remote_access,
                                  op_.keyless_subnets);
}

void Fleet::add_routes() {
    /* The fleet's own routes. Without a bearer key they answer the local operator only, on the
     * very rule the engine's other admin routes apply: loopback socket, no foreign Origin, and a
     * Host that names this box. The socket alone forges -- a rebinding page or a localhost proxy
     * is loopback for any caller -- so all three legs are read here too (docs/GUIDE.md). */
    auto guard = [this](const server::HttpRequest& q) -> std::optional<server::HttpResponse> {
        if (operator_ok(q))
            return std::nullopt;
        return server::HttpResponse::json_body(
            403, server::error_body(q.path, 403, "permission_error",
                                    "the fleet's admin routes answer the local operator only "
                                    "unless an api key is configured"));
    };
    auto ok = [](json j) { return server::HttpResponse::json_body(200, j.dump()); };
    auto bad = [](const server::HttpRequest& q, int st, const std::string& m) {
        return server::HttpResponse::json_body(st, server::error_body(q.path, st, "invalid_request_error", m));
    };
    front_.route("GET", "/admin/fleet", [this, guard, ok](const server::HttpRequest& q) {
        if (auto g = guard(q)) return *g;
        return ok(status());
    });
    /* The dashboard's history (server/history.h): with `model` the hour of that model's figures,
     * its finished requests and, as `live`, its latest /stats object; without it the fleet's, with
     * /admin/fleet's object as `live`. `since` (unix seconds) asks for what came after. Every byte
     * comes from the sampler's last read, so a page that polls this reads nothing of the engine:
     * it neither brings a model back nor costs a running one anything. A model's history is as
     * open as its /stats, whose figures it repeats, and the fleet's as guarded as /admin/fleet:
     * a browser the fleet view is refused to still draws the server's own model from it. */
    front_.route("GET", "/history", [this, guard, ok](const server::HttpRequest& q) {
        double since = 0;
        if (auto it = q.query.find("since"); it != q.query.end()) since = std::strtod(it->second.c_str(), nullptr);
        if (auto it = q.query.find("model"); it != q.query.end() && !it->second.empty())
            return server::HttpResponse::json_body(200, history_.model_body(it->second, since));
        if (auto g = guard(q)) return *g;
        return server::HttpResponse::json_body(200, history_.fleet_body(since));
    });
    /* The server's own recent log lines, newest-last, from the in-process ring (rad_internal.h):
     * the dashboard cannot tail the server's stderr file — it IS the server — so this is how a
     * browser reads what the engine says. `since` is a sequence number for incremental polls,
     * `tail` caps the count (default 500, most 4096). Reading the ring touches nothing: no model
     * wakes, nothing blocks. As guarded as /admin/fleet — the lines name paths, models, errors. */
    front_.route("GET", "/admin/logs", [this, guard](const server::HttpRequest& q) {
        if (auto g = guard(q)) return *g;
        uint64_t since = 0;
        size_t tail = 500;
        if (auto it = q.query.find("since"); it != q.query.end()) since = std::strtoull(it->second.c_str(), nullptr, 10);
        if (auto it = q.query.find("tail"); it != q.query.end()) {
            tail = (size_t)std::strtoul(it->second.c_str(), nullptr, 10);
            if (tail < 1) tail = 1;
            if (tail > 4096) tail = 4096;
        }
        uint64_t newest = 0;
        const auto entries = log_ring_read(since, tail, &newest);
        json arr = json::array();
        for (const LogRingEntry& e : entries)
            arr.push_back({ { "seq", e.seq }, { "ts", e.wall_s }, { "level", e.level }, { "text", e.text } });
        json body = { { "entries", arr }, { "newest", newest } };
        return server::HttpResponse::json_body(200, body.dump());
    });
    /* How the server can be reached: bind posture, key posture, and the interface addresses
     * only the engine can enumerate — the dashboard's access view renders these into endpoints
     * and client snippets. Static per process (reload refuses a server: change), so a page asks
     * once. The key itself is deliberately NOT served: in the keyring world the caller's key
     * and the configured key are different material, and a route that hands an operator-scope
     * plaintext to every operator viewer leaks credentials across operators. Clients mint
     * their own keys at /admin/keys — the dashboard's keys panel is the surface for it. */
    front_.route("GET", "/admin/access", [this, guard](const server::HttpRequest& q) {
        if (auto g = guard(q)) return *g;
        const bool keyed = !op_.api_key.empty();
        const auto lan = server::lan_addresses();
        json lan_arr = json::array();
        for (const std::string& a : lan) lan_arr.push_back(a);
        json subnets_arr = json::array();
        for (const std::string& s : op_.keyless_subnets) subnets_arr.push_back(s);
        json allow_hosts_arr = json::array();
        for (const std::string& h : op_.allow_hosts) allow_hosts_arr.push_back(h);
        char host_buf[256] = {};
        std::string machine_host;
        if (::gethostname(host_buf, sizeof(host_buf) - 1) == 0) {
            host_buf[sizeof(host_buf) - 1] = '\0';
            machine_host = host_buf;
        }
        const bool wildcard = access_host_wildcard(op_.host);
        json body = {
            { "bind_host", op_.host },
            { "port", op_.port },
            { "keyed", keyed },
            { "keyless_remote_access", op_.keyless_remote_access },
            { "loopback_keyless", op_.loopback_keyless },
            { "keyless_subnets", subnets_arr },
            { "allow_hosts", allow_hosts_arr },
            { "hostname", machine_host },
            { "wildcard", wildcard },
            { "lan_addresses", lan_arr },
            { "reach", access_reach(op_.host) },
        };
        return server::HttpResponse::json_body(200, body.dump());
    });
    /* A command run by the scheduler thread, its answer awaited. */
    auto run_cmd = [this](std::function<std::string()> f, int64_t wait_ms) -> std::pair<bool, std::string> {
        auto p = std::make_shared<std::promise<std::string>>();
        std::future<std::string> fu = p->get_future();
        post([p, f](bool run) { p->set_value(run ? f() : std::string("server is stopping")); });
        if (fu.wait_for(std::chrono::milliseconds(wait_ms)) != std::future_status::ready)
            return { false, "still running" };
        return { true, fu.get() };
    };
    /* The keyring's management surface (docs/GUIDE.md): the credentials every other admin
     * route is guarded by are themselves created, listed, rotated and revoked here — operator
     * scope only, by the same guard. The plaintext of a key appears exactly once in its
     * create/rotate response; at rest the ring holds domain-separated SHA3-256 digests, so a
     * list answer carries metadata only. Errors are plain invalid_request_error json, the
     * fleet's own shape. */
    front_.route("GET", "/admin/keys", [this, guard, ok](const server::HttpRequest& q) {
        if (auto g = guard(q)) return *g;
        json arr = json::array();
        for (const server::KeyInfo& k : keyring_->list())
            arr.push_back({
                { "name", k.name },
                { "scope", server::key_scope_name(k.scope) },
                { "created", k.created_unix },
                { "last_used", k.last_used_unix },
            });
        json body = { { "object", "list" }, { "data", arr } };
        return ok(body);
    });
    front_.route("POST", "/admin/keys", [this, guard, ok, bad](const server::HttpRequest& q) {
        if (auto g = guard(q)) return *g;
        const json body = json::parse(q.body, nullptr, false);
        if (body.is_discarded() || !body.is_object())
            return bad(q, 400, "expected a json object {\"name\": ..., \"scope\": ...}");
        const std::string name = body.contains("name") && body["name"].is_string()
                                     ? body["name"].get<std::string>() : "";
        const std::string scope_text = body.contains("scope") && body["scope"].is_string()
                                           ? body["scope"].get<std::string>() : "operator";
        server::KeyScope scope;
        if (!server::key_scope_parse(scope_text, scope))
            return bad(q, 400, "scope is 'operator' or 'service'");
        std::string err;
        const auto made = keyring_->create(name, scope, &err);
        if (!made) return bad(q, 400, err);
        json out = {
            { "name", made->info.name },
            { "scope", server::key_scope_name(made->info.scope) },
            { "created", made->info.created_unix },
            { "key", made->plaintext },
        };
        RAD_INFO("keyring: key '%s' created (%s scope)", made->info.name.c_str(),
                 server::key_scope_name(made->info.scope));
        return ok(out);
    });
    front_.route("POST", "/admin/keys/:name/rotate", [this, guard, ok, bad](const server::HttpRequest& q) {
        if (auto g = guard(q)) return *g;
        std::string err;
        const auto made = keyring_->rotate(q.param("name"), &err);
        if (!made) return bad(q, 404, err);
        json out = {
            { "name", made->info.name },
            { "scope", server::key_scope_name(made->info.scope) },
            { "created", made->info.created_unix },
            { "key", made->plaintext },
        };
        RAD_INFO("keyring: key '%s' rotated — the previous material is dead", made->info.name.c_str());
        return ok(out);
    });
    front_.route("DELETE", "/admin/keys/:name", [this, guard, ok, bad](const server::HttpRequest& q) {
        if (auto g = guard(q)) return *g;
        const std::string name = q.param("name");
        std::string err;
        switch (keyring_->revoke(name, &err)) {
        case server::Keyring::RevokeOutcome::ok: break;
        case server::Keyring::RevokeOutcome::absent: return bad(q, 404, err);
        case server::Keyring::RevokeOutcome::invariant_refused: return bad(q, 409, err);
        case server::Keyring::RevokeOutcome::io_error: return bad(q, 500, err);
        }
        RAD_INFO("keyring: key '%s' revoked", name.c_str());
        json out = { { "name", name }, { "revoked", true } };
        return ok(out);
    });
    /* The pin surface (ADR-0076 §6) mirrors the keys surface minus rotation and minus all
     * secrecy machinery: a pin is public identity material, so it is listed in full and the
     * registration response carries nothing a list response would not. There is no rotate —
     * a rotated peer identity is a NEW pin, and continuity is the operator's re-registration
     * decision, never an inference. */
    front_.route("GET", "/admin/pins", [this, guard, ok](const server::HttpRequest& q) {
        if (auto g = guard(q)) return *g;
        json arr = json::array();
        for (const server::PinInfo& p : keyring_->list_pins())
            arr.push_back({
                { "name", p.name },
                { "pin", p.pin },
                { "scope", server::key_scope_name(p.scope) },
                { "created", p.created_unix },
                { "last_used", p.last_used_unix },
            });
        json body = { { "object", "list" }, { "data", arr } };
        return ok(body);
    });
    front_.route("POST", "/admin/pins", [this, guard, ok, bad](const server::HttpRequest& q) {
        if (auto g = guard(q)) return *g;
        const json body = json::parse(q.body, nullptr, false);
        if (body.is_discarded() || !body.is_object())
            return bad(q, 400, "expected a json object {\"name\": ..., \"pin\": ..., \"scope\": ...}");
        const std::string name = body.contains("name") && body["name"].is_string()
                                     ? body["name"].get<std::string>() : "";
        const std::string pin = body.contains("pin") && body["pin"].is_string()
                                    ? body["pin"].get<std::string>() : "";
        const std::string scope_text = body.contains("scope") && body["scope"].is_string()
                                           ? body["scope"].get<std::string>() : "service";
        server::KeyScope scope;
        if (!server::key_scope_parse(scope_text, scope))
            return bad(q, 400, "scope is 'operator' or 'service'");
        std::string err;
        if (!keyring_->register_pin(name, pin, scope, &err)) return bad(q, 400, err);
        RAD_INFO("keyring: pin '%s' registered (%s scope)", name.c_str(),
                 server::key_scope_name(scope));
        json out = {
            { "name", name },
            { "pin", pin },
            { "scope", server::key_scope_name(scope) },
            { "registered", true },
        };
        return ok(out);
    });
    front_.route("DELETE", "/admin/pins/:name", [this, guard, ok, bad](const server::HttpRequest& q) {
        if (auto g = guard(q)) return *g;
        const std::string name = q.param("name");
        std::string err;
        switch (keyring_->revoke_pin(name, &err)) {
        case server::Keyring::RevokeOutcome::ok: break;
        case server::Keyring::RevokeOutcome::absent: return bad(q, 404, err);
        case server::Keyring::RevokeOutcome::invariant_refused: return bad(q, 409, err);
        case server::Keyring::RevokeOutcome::io_error: return bad(q, 500, err);
        }
        RAD_INFO("keyring: pin '%s' revoked — the peer's attestations are dead from this moment",
                 name.c_str());
        json out = { { "name", name }, { "revoked", true } };
        return ok(out);
    });
    front_.route("GET", "/admin/memory", [this, guard](const server::HttpRequest& q) {
        if (auto g = guard(q)) return *g;
        const std::string& mu = fc_.models.front().cfg.memory_url;
        if (mu.empty())
            return server::HttpResponse::json_body(200, R"({"configured":false})");
        /* The URL was loopback-validated at config parse; split host:port the same way the
         * Server does. */
        std::string rest = mu.rfind("http://", 0) == 0 ? mu.substr(7) : mu;
        const size_t slash = rest.find('/');
        std::string authority = rest.substr(0, slash);
        const size_t colon = authority.rfind(':');
        const std::string host = colon == std::string::npos ? authority : authority.substr(0, colon);
        const int port = colon == std::string::npos ? 80 : std::atoi(authority.c_str() + colon + 1);

        static MemoryStatusMemo& memo = memory_status_memo();
        const int64_t now = (int64_t)time(nullptr);
        bool need = false;
        {
            std::lock_guard<std::mutex> lk(memo.mu);
            if (memo.url != mu) {
                /* A mutex does not move, so the reset is field-wise; the lock this scope holds
                 * is what makes resetting safe at all. */
                memo.body = json();
                memo.attempt_at = 0;
                memo.content_at = 0;
                memo.have = false;
                memo.last_ok = false;
                memo.url = mu;
            }
            need = now - memo.attempt_at >= 15;
        }
        if (need) {
            std::string body;
            const bool okfetch = server::loopback_get(host, port, "/memory/status", 400,
                                                      nullptr, &body);
            json st = okfetch ? json::parse(body, nullptr, false) : json();
            std::lock_guard<std::mutex> lk(memo.mu);
            memo.attempt_at = now;
            if (st.is_object() && !st.empty()) {
                memo.body = st;
                memo.content_at = now;
                memo.have = true;
                memo.last_ok = true;
            } else {
                memo.last_ok = false;
            }
        }
        json out;
        bool reachable, fresh;
        {
            std::lock_guard<std::mutex> lk(memo.mu);
            out = memo.have ? memo.body : json::object();
            reachable = memo.last_ok;
            fresh = memo.have && now - memo.content_at < 15;
        }
        out["configured"] = true;
        out["url"] = mu;
        out["reachable"] = reachable;
        out["stale"] = !fresh && memo.have;
        return server::HttpResponse::json_body(200, out.dump());
    });
    front_.route("POST", "/admin/models/:name/:action",
                 [this, guard, ok, bad, run_cmd](const server::HttpRequest& q) {
        if (auto g = guard(q)) return *g;
        std::string name = q.param("name");
        const std::string action = q.param("action");
        /* Inference resolves aliases, so admin does too — one namespace, or the operator cannot
         * act on the very names the API answers to. The canonical id carries the rest of the
         * handler. The front's locks are never taken under mu_ (lock order: mu_ first). */
        bool resolved = false, ambiguous = false;
        {
            std::lock_guard<std::mutex> lk(mu_);
            if (Model* m = resolve(name, &ambiguous)) {
                name = m->entry.name;
                resolved = true;
            } else if (ambiguous) {
                std::string who;
                for (const std::string& c : alias_claimants(name))
                    who += (who.empty() ? "" : ", ") + c;
                return bad(q, 409, "alias '" + name + "' is ambiguous — claimed by " + who +
                                   "; name the entry id");
            }
        }
        if (!resolved) {
            bool known = false;
            for (const std::string& n : front_.names()) known |= n == name;
            if (!known) {
                std::string cand;
                {
                    std::lock_guard<std::mutex> lk(mu_);
                    int shown = 0;
                    for (auto& m : models_) {
                        if (shown == 10) { cand += ", ..."; break; }
                        cand += (cand.empty() ? "" : ", ") + m->entry.name;
                        ++shown;
                    }
                }
                return bad(q, 404, "no model '" + name + "' is configured" +
                                   (cand.empty() ? "" : "; configured: " + cand));
            }
        }
        if (front_.is_virtual(name)) {
            std::string members;
            for (const std::string& m : front_.virtual_members(name))
                members += (members.empty() ? "" : ", ") + m;
            return bad(q, 409, "'" + name + "' is a virtual id: load, park, unload, pin or unpin "
                                          "one of its members" +
                                          (members.empty() ? "" : " (" + members + ")"));
        }
        if (action == "load") {
            front_.retry(name);
            /* Waits for the load unless ?wait=0. */
            if (q.query.count("wait") && q.query.at("wait") == "0") {
                demand(name);
                return server::HttpResponse::json_body(202, json({ { "id", name }, { "state", "loading" } }).dump());
            }
            /* While it waits, the load is demanded (Fleet::demanded); a client that leaves takes
             * that with it, and a load nothing else waits for stops. */
            int64_t cancels = 0;
            {
                std::lock_guard<std::mutex> lk(mu_);
                ++admin_waits_[name];
                if (Model* m = find(name)) cancels = m->cancels;
            }
            auto release = [this, name](Fleet*) {
                std::lock_guard<std::mutex> lk(mu_);
                if (--admin_waits_[name] <= 0) admin_waits_.erase(name);
            };
            std::unique_ptr<Fleet, decltype(release)> admin_wait(this, release);
            demand(name);
            const auto until = std::chrono::steady_clock::now() +
                               std::chrono::milliseconds(view().load_timeout_ms);
            for (;;) {
                if (q.peer_gone()) {
                    admin_wait.reset();
                    post([this, name](bool run) {
                        if (run && cancel_load(name, /*unwanted=*/true))
                            RAD_INFO("model %s: its admin load's client left and nothing else waits "
                                     "for it; the load stops", name.c_str());
                    });
                    return server::HttpResponse::text(499, "client closed");
                }
                if (g_stop.load() || front_.stopping())
                    return bad(q, 503, "server is stopping");
                {
                    std::lock_guard<std::mutex> lk(mu_);
                    const Model* m = find(name);
                    if (!m) return bad(q, 404, "no model '" + name + "' is configured");
                    if (m->cancels != cancels) return bad(q, 409, "its load was cancelled");
                }
                const server::Front::Activity a = front_.activity(name);
                if (a.state == server::Front::State::Open) break;
                if (a.state == server::Front::State::Failed) {
                    std::lock_guard<std::mutex> lk(mu_);
                    Model* m = find(name);
                    return bad(q, 503, "it did not load: " + (m ? m->error : std::string("?")));
                }
                if (std::chrono::steady_clock::now() > until) return bad(q, 503, "it did not load in time");
                std::this_thread::sleep_for(std::chrono::milliseconds(50));
            }
            return ok({ { "id", name }, { "state", "resident" } });
        }
        if (action == "unload" || action == "park") {
            const bool unl = action == "unload";
            int64_t cancels = 0;
            {
                std::lock_guard<std::mutex> lk(mu_);
                if (const Model* m = find(name)) cancels = m->cancels;
            }
            const auto r = run_cmd([this, name, unl] {
                Model* m = find(name);
                /* A load or restore in flight stops at its next safe point and the model is
                 * unloaded (finish_cancel); one not started yet is dropped. */
                if (unl && m) {
                    const int op = m->op.load();
                    if (m->entry.pin && (op == kLoad || op == kRestore)) return std::string("pinned");
                    if (cancel_load(name, /*unwanted=*/false)) return std::string("cancelling");
                }
                if (!m || !m->engine) return std::string(unl ? "" : "not loaded");
                if (m->entry.pin) return std::string("pinned");
                /* Never wedge Fleet::loop() for minutes behind a model that is waiting on room
                 * or running a long load/restore: wait briefly, then return 409 busy. */
                for (int i = 0; i < 100 && m->op.load() != kIdle; ++i)
                    std::this_thread::sleep_for(std::chrono::milliseconds(20));
                int expect = kIdle;
                if (!m->op.compare_exchange_strong(expect, unl ? kUnload : kEvict)) return std::string("busy");
                std::string res;
                if (unl) {
                    if (!unload(*m, fc_.drain_timeout_ms, "asked by the admin route"))
                        res = "device fence prevents unload; memory remains owned";
                }
                else if (!m->parked && park(*m, {}, "asked by the admin route") < 0) res = "could not park (see the log)";
                m->op.store(kIdle);
                return res;
            }, view().drain_timeout_ms + 120000);
            if (!r.first)
                return server::HttpResponse::json_body(202, json({ { "id", name }, { "state", unl ? "unloading" : "parking" } }).dump());
            if (r.second == "cancelling") {
                const auto until = std::chrono::steady_clock::now() +
                                   std::chrono::milliseconds(view().drain_timeout_ms + 120000);
                for (;;) {
                    {
                        std::lock_guard<std::mutex> lk(mu_);
                        const Model* m = find(name);
                        if (!m) break;
                        if (m->cancel.load() == kCancelNone) {
                            /* An unload's cancel counts once the engine is gone (finish_cancel). */
                            if (m->cancels == cancels)
                                return bad(q, 409, "model '" + name + "': device fence prevents unload; "
                                                   "memory remains owned");
                            break;
                        }
                    }
                    if (std::chrono::steady_clock::now() > until || g_stop.load())
                        return server::HttpResponse::json_body(202, json({ { "id", name }, { "state", "unloading" } }).dump());
                    std::this_thread::sleep_for(std::chrono::milliseconds(50));
                }
                return ok({ { "id", name }, { "state", "cold" } });
            }
            if (r.second == "pinned") return bad(q, 409, "model '" + name + "' is pinned; unpin it first");
            if (!r.second.empty()) return bad(q, 409, "model '" + name + "': " + r.second);
            return ok({ { "id", name }, { "state", unl ? "cold" : "parked" } });
        }
        if (action == "choose") {
            /* The use case behind every "I want this one" gesture — picker selection, TUI row
             * activation, dashboard click: one endpoint, one ordering, no surface reimplements
             * it. Phase 1 flips pins atomically on the scheduler thread; phase 2 retires the
             * other residents gracefully so their prefix caches save; the choice's load was
             * already demanded in phase 1 and proceeds as room appears. */
            auto retiring = std::make_shared<std::vector<std::string>>();
            const auto r1 = run_cmd([this, name, retiring] {
                return choose(name, retiring.get());
            }, 60000);
            if (!r1.first) return bad(q, 409, "scheduler busy; the choice was not taken");
            if (!r1.second.empty()) return bad(q, 404, r1.second);
            std::vector<std::string> stuck;
            for (const std::string& other : *retiring) {
                const auto r2 = run_cmd([this, other] {
                    Model* m = find(other);
                    if (!m || !m->engine) return std::string();
                    /* A load in flight cancels into its own unload — nothing more to do. */
                    if (cancel_load(other, /*unwanted=*/false)) return std::string();
                    for (int i = 0; i < 100 && m->op.load() != kIdle; ++i)
                        std::this_thread::sleep_for(std::chrono::milliseconds(20));
                    int expect = kIdle;
                    if (!m->op.compare_exchange_strong(expect, kUnload)) return std::string("busy");
                    std::string res;
                    if (!unload(*m, fc_.drain_timeout_ms, "retired by the operator's choice"))
                        res = "device fence prevents unload; memory remains owned";
                    m->op.store(kIdle);
                    return res;
                }, view().drain_timeout_ms + 120000);
                if (!r2.first || !r2.second.empty()) stuck.push_back(other);
            }
            json out = { { "id", name }, { "chosen", true }, { "pinned", true } };
            if (!retiring->empty()) out["retiring"] = *retiring;
            if (!stuck.empty()) out["still_retiring"] = stuck;
            const Model* cm = nullptr;
            {
                std::lock_guard<std::mutex> lk(mu_);
                cm = find(name);
            }
            out["state"] = (cm && cm->engine) ? "resident" : "loading";
            return server::HttpResponse::json_body(202, out.dump());
        }
        if (action == "pin" || action == "unpin") {
            const bool pin = action == "pin";
            run_cmd([this, name, pin] {
                std::lock_guard<std::mutex> lk(mu_);
                if (Model* m = find(name)) {
                    m->entry.pin = pin;
                    m->pinned.store(pin, std::memory_order_release);
                }
                return std::string();
            }, 600000);
            if (pin) demand(name);
            return ok({ { "id", name }, { "pinned", pin } });
        }
        if (action == "max-in-flight") {
            if (q.body.size() > 4096)
                return bad(q, 400, "request body too large");
            const json body = json::parse(q.body, nullptr, false);
            if (body.is_discarded() || !body.is_object() ||
                !body.contains("max_in_flight") || !body["max_in_flight"].is_number_integer())
                return bad(q, 400, "body must be a JSON object with an integer `max_in_flight`");
            const int64_t want = body["max_in_flight"].get<int64_t>();
            int64_t ceiling = 0;
            std::shared_ptr<Engine> eng;
            {
                std::lock_guard<std::mutex> lk(mu_);
                Model* m = find(name);
                if (!m) return bad(q, 404, "no model '" + name + "' is configured");
                eng = m->engine;
                ceiling = eng ? eng->max_seqs() : m->entry.cfg.max_seqs;
                if (ceiling <= 0)
                    return bad(q, 409, "model '" + name + "' has no resolved max_num_seqs yet; load it first");
                if (want < 1 || want > ceiling)
                    return bad(q, 400, fmt("max_in_flight must be between 1 and max_num_seqs (%lld)",
                                           (long long)ceiling));
                m->max_in_flight_override = want;
            }
            if (eng) (void)eng->set_max_in_flight(want);
            const server::Front::Activity act = front_.activity(name);
            return ok({ { "id", name }, { "max_in_flight", want }, { "max_num_seqs", ceiling },
                        { "waiting", act.waiting } });
        }
        return bad(q, 404, "no admin action '" + action + "'; load, park, unload, pin, unpin or max-in-flight");
    });
    front_.route("POST", "/admin/reload", [this, guard, ok, bad, run_cmd](const server::HttpRequest& q) {
        if (auto g = guard(q)) return *g;
        const auto r = run_cmd([this] { return reload(); }, 3600000);
        if (!r.second.empty()) return bad(q, 400, "reload refused: " + r.second);
        return ok({ { "reloaded", view().path } });
    });
    /* What reload would make of the body as the file, without writing it or touching the fleet:
     * the models and virtual names it would serve, or reload's refusal. The body is the YAML
     * itself. */
    front_.route("POST", "/admin/reload/check", [this, guard, ok, bad, run_cmd](const server::HttpRequest& q) {
        if (auto g = guard(q)) return *g;
        auto out = std::make_shared<json>(json{ { "models", json::array() }, { "virtual", json::array() } });
        const auto r = run_cmd([this, out, text = q.body] {
            FleetConfig nf;
            const std::string why = check(text, "<request body>", &nf);
            if (why.empty()) {
                for (const ModelEntry& e : nf.models) (*out)["models"].push_back(e.name);
                for (const VirtualEntry& v : nf.virtuals) (*out)["virtual"].push_back(v.name);
            }
            return why;
        }, 600000);
        if (!r.second.empty()) return bad(q, 400, "reload refused: " + r.second);
        return ok(*out);
    });
    /* ---- Empyrean Studio: server-side Hugging Face search proxy (keeps CSP connect-src 'self') ----
     * exploration-first: query, author/org, task lane, tag filter, sort and limit all pass
     * through to the hub API. the script charset-pins every parameter; argv is shell-free. */
    front_.route("GET", "/admin/hf/search", [this, guard, bad](const server::HttpRequest& q) {
        if (auto g = guard(q)) return *g;
        std::string query = "*";
        if (auto it = q.query.find("q"); it != q.query.end() && !it->second.empty()) {
            query = it->second;
        }
        if (query.size() > 128) query.resize(128);
        for (char c : query) {
            if ((unsigned char)c < 0x20 || c == 0x7f)
                return bad(q, 400, "query contains disallowed control characters");
        }
        const std::string scripts = empyrean_scripts_dir();
        if (scripts.empty())
            return bad(q, 500, "could not locate engine scripts directory");

        std::vector<std::string> argv = { "python3", scripts + "/rad-hf-search", "search", query };
        std::string limit = "24";
        if (auto it = q.query.find("limit"); it != q.query.end() && !it->second.empty()) {
            limit = it->second.size() > 3 ? it->second.substr(0, 3) : it->second;
        }
        argv.push_back(limit);
        auto passthrough = [&](const char* key, const char* flag, size_t maxlen) {
            auto it = q.query.find(key);
            if (it == q.query.end() || it->second.empty()) return;
            std::string val = it->second;
            if (val.size() > maxlen) val.resize(maxlen);
            for (char c : val) {
                if ((unsigned char)c < 0x20 || c == 0x7f) return;
            }
            argv.push_back(flag);
            argv.push_back(val);
        };
        passthrough("author", "--author", 96);
        passthrough("sort", "--sort", 24);
        passthrough("direction", "--direction", 4);
        passthrough("pipeline_tag", "--pipeline-tag", 64);
        passthrough("filter", "--filter", 64);

        std::string out;
        int rc = -1;
        if (!run_exec_capture(argv, 15000, &out, &rc))
            return bad(q, 504, "Hugging Face search timed out");
        const json parsed = json::parse(out, nullptr, false);
        if (rc != 0 || parsed.is_discarded() || !parsed.is_array())
            return bad(q, 502, "Hugging Face search failed (exit " + std::to_string(rc) + "): " + out.substr(0, 240));
        return server::HttpResponse::json_body(200, parsed.dump());
    });

    /* per-repo drill-down: real file sizes, format variants, arch detection, recipe
     * coverage, card excerpt — everything the lazy expand needs in one round trip. */
    front_.route("GET", "/admin/hf/repo", [this, guard, bad](const server::HttpRequest& q) {
        if (auto g = guard(q)) return *g;
        auto it = q.query.find("id");
        if (it == q.query.end() || it->second.empty())
            return bad(q, 400, "missing id=<org/name>");
        std::string id = it->second;
        if (id.size() > 200) return bad(q, 400, "id too long");
        int slashes = 0;
        for (char c : id) {
            if (c == '/') slashes++;
            else if (!((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') ||
                       c == '.' || c == '_' || c == '-'))
                return bad(q, 400, "id charset must be [A-Za-z0-9._-/]");
        }
        if (slashes != 1) return bad(q, 400, "id must be exactly <org>/<name>");
        const std::string scripts = empyrean_scripts_dir();
        if (scripts.empty())
            return bad(q, 500, "could not locate engine scripts directory");
        std::string out;
        int rc = -1;
        if (!run_exec_capture({ "python3", scripts + "/rad-hf-search", "repo", id }, 22000, &out, &rc))
            return bad(q, 504, "Hugging Face repo fetch timed out");
        const json parsed = json::parse(out, nullptr, false);
        if (rc != 0 || parsed.is_discarded() || !parsed.is_object())
            return bad(q, 502, "Hugging Face repo fetch failed (exit " + std::to_string(rc) + "): " + out.substr(0, 240));
        return server::HttpResponse::json_body(200, parsed.dump());
    });

    /* checkpoint-health scan: dead neurons, quant-breaking outliers, MoE router skew,
     * quant corruption — the "is this checkpoint WORTH installing" signal, streamed
     * over HTTP Range by the vendored weight-xray snapshot (scripts/rad-xray-scan,
     * tens of MB, never the shards). Advisory by design: the hub degrades to a quiet
     * note when this errors, and the script caches successful scans per repo. */
    front_.route("GET", "/admin/xray/scan", [this, guard, bad](const server::HttpRequest& q) {
        if (auto g = guard(q)) return *g;
        auto it = q.query.find("repo");
        if (it == q.query.end() || it->second.empty())
            return bad(q, 400, "missing repo=<org/name>");
        std::string id = it->second;
        if (id.size() > 200) return bad(q, 400, "repo too long");
        int slashes = 0;
        for (char c : id) {
            if (c == '/') slashes++;
            else if (!((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') ||
                       c == '.' || c == '_' || c == '-'))
                return bad(q, 400, "repo charset must be [A-Za-z0-9._-/]");
        }
        if (slashes != 1) return bad(q, 400, "repo must be exactly <org>/<name>");
        const std::string scripts = empyrean_scripts_dir();
        if (scripts.empty())
            return bad(q, 500, "could not locate engine scripts directory");
        std::vector<std::string> argv = { "python3", scripts + "/rad-xray-scan", id };
        if (q.query.count("refresh") && q.query.at("refresh") == "1")
            argv.push_back("--refresh");
        std::string out;
        int rc = -1;
        if (!run_exec_capture(argv, 60000, &out, &rc))
            return bad(q, 504, "checkpoint health scan timed out");
        const json parsed = json::parse(out, nullptr, false);
        if (parsed.is_discarded() || !parsed.is_object())
            return bad(q, 502, "checkpoint health scan failed (exit " + std::to_string(rc) + "): " + out.substr(0, 240));
        /* a well-formed error document (gated/missing/unavailable) is a 200 too —
         * the drill-down renders the degraded note from the same shape either way */
        return server::HttpResponse::json_body(200, parsed.dump());
    });

    /* local library scan: unregistered .rad containers and convertible checkpoints
     * the fleet does not know about. read-only filesystem walk, time-capped. */
    front_.route("GET", "/admin/local/scan", [this, guard, bad](const server::HttpRequest& q) {
        if (auto g = guard(q)) return *g;
        const std::string scripts = empyrean_scripts_dir();
        if (scripts.empty())
            return bad(q, 500, "could not locate engine scripts directory");
        std::string out;
        int rc = -1;
        if (!run_exec_capture({ "python3", scripts + "/rad-local-scan" }, 12000, &out, &rc))
            return bad(q, 504, "local library scan timed out");
        const json parsed = json::parse(out, nullptr, false);
        if (rc != 0 || parsed.is_discarded() || !parsed.is_object())
            return bad(q, 502, "local library scan failed (exit " + std::to_string(rc) + "): " + out.substr(0, 240));
        return server::HttpResponse::json_body(200, parsed.dump());
    });

    /* ---- Empyrean Studio: onboard / convert / measured auto-tune routes ---- */
    front_.route("POST", "/admin/onboard/plan", [this, guard, bad](const server::HttpRequest& q) {
        if (auto g = guard(q)) return *g;
        const json body = json::parse(q.body, nullptr, false);
        if (body.is_discarded() || !body.is_object() || !body.contains("target") || !body["target"].is_string())
            return bad(q, 400, "expected {\"target\": \"<hf-repo-or-path>\"}");
        const std::string target = expand_tilde_path(body["target"].get<std::string>());
        if (!safe_onboard_target(target))
            return bad(q, 400, "target contains disallowed characters or traversal");
        const std::string scripts = empyrean_scripts_dir();
        if (scripts.empty())
            return bad(q, 500, "could not locate engine scripts directory");
        const std::string script = scripts + "/rad-prep";
        std::string out;
        int rc = -1;
        if (!run_exec_capture({ "python3", script, "--plan-only", "--json", target }, 35000, &out, &rc))
            return bad(q, 504, "pre-flight analysis timed out");
        const json parsed = json::parse(out, nullptr, false);
        if (parsed.is_discarded() || !parsed.is_object())
            return bad(q, 502, "rad-prep returned invalid JSON (exit " + std::to_string(rc) + "): " + out.substr(0, 240));
        return server::HttpResponse::json_body(200, parsed.dump());
    });
    front_.route("GET", "/admin/onboard/status", [this, guard](const server::HttpRequest& q) {
        if (auto g = guard(q)) return *g;
        return server::HttpResponse::json_body(200, onboard_state().snapshot().dump());
    });
    front_.route("POST", "/admin/onboard/cancel", [this, guard](const server::HttpRequest& q) {
        if (auto g = guard(q)) return *g;
        onboard_state().cancel_and_join();
        return server::HttpResponse::json_body(200, onboard_state().snapshot().dump());
    });
    front_.route("POST", "/admin/onboard/run", [this, guard, bad](const server::HttpRequest& q) {
        if (auto g = guard(q)) return *g;
        const json body = json::parse(q.body, nullptr, false);
        if (body.is_discarded() || !body.is_object())
            return bad(q, 400, "expected a JSON object");
        const std::string mode = body.contains("mode") && body["mode"].is_string()
                                     ? body["mode"].get<std::string>() : "add";
        if (mode != "add" && mode != "tune" && mode != "audit")
            return bad(q, 400, "mode must be 'add', 'tune', or 'audit'");
        if (!body.contains("target") || !body["target"].is_string())
            return bad(q, 400, "missing 'target'");
        const std::string raw_target = expand_tilde_path(body["target"].get<std::string>());
        if (!safe_onboard_target(raw_target))
            return bad(q, 400, "target contains disallowed characters or traversal");
        const bool do_tune = body.contains("tune") && body["tune"].is_boolean() ? body["tune"].get<bool>() : true;
        const bool fast = body.contains("fast") && body["fast"].is_boolean() ? body["fast"].get<bool>() : false;
        std::string pack = body.contains("pack") && body["pack"].is_string()
                               ? body["pack"].get<std::string>() : "auto";
        if (pack != "auto" && pack != "quick" && pack != "agent" && pack != "full") pack = "quick";
        const std::string scripts = empyrean_scripts_dir();
        if (scripts.empty())
            return bad(q, 500, "could not locate engine scripts directory");

        std::vector<std::string> argv;
        std::string job_target = raw_target;
        if (mode == "add") {
            argv = { "python3", scripts + "/rad-prep", raw_target, "--go" };
            if (do_tune) argv.push_back("--tune");
        } else if (mode == "audit") {
            const std::string base_url = "http://127.0.0.1:" + std::to_string(op_.port) + "/v1";
            argv = { "python3", scripts + "/rad-audit", "--model", raw_target, "--pack", pack, "--base-url", base_url };
        } else {
            std::string model_path = raw_target;
            std::string model_name;
            {
                std::lock_guard<std::mutex> lk(mu_);
                if (Model* m = resolve(raw_target, nullptr)) {
                    model_name = m->entry.name;
                    model_path = m->entry.cfg.model;
                }
            }
            if (model_name.empty()) {
                model_name = std::filesystem::path(model_path).stem().string();
            }
            if (fast) {
                std::filesystem::path bin = std::filesystem::path(scripts).parent_path() / "build" / "bin" / "rad-autotune";
                argv = { bin.string(), model_path, "--id", model_name, "--apply", "--fleet-yaml", view().path };
            } else {
                const std::string runtime_yaml = view().path;
                argv = {
                    "python3", scripts + "/rad-hillclimb",
                    "--model", model_path,
                    "--model-name", model_name,
                    "--apply", "--unload-fleet", "--run-rad-tune", "--reload-fleet",
                    "--fleet-yaml", runtime_yaml,
                };
                /* The runtime YAML is generated from the source fleet.yaml; mirror the measured
                 * keys back so a restart does not lose the tune. */
                const char* src_env = std::getenv("EMPYREAN_FLEET_SOURCE");
                if (src_env && *src_env) {
                    std::error_code src_ec, run_ec;
                    const auto src_p = std::filesystem::weakly_canonical(src_env, src_ec);
                    const auto run_p = std::filesystem::weakly_canonical(runtime_yaml, run_ec);
                    if (!src_ec && !run_ec && src_p != run_p) {
                        argv.push_back("--source-fleet-yaml");
                        argv.push_back(src_env);
                    }
                }
            }
            job_target = model_name;
        }

        OnboardJobState& st = onboard_state();
        std::thread old_reader;
        {
            std::lock_guard<std::mutex> lk(st.mu);
            if (st.active)
                return bad(q, 409, "another onboard/tune job is already running (" + st.target + ")");
            if (st.reader.joinable()) old_reader = std::move(st.reader);
            int fds[2];
            if (::pipe(fds) != 0) return bad(q, 500, "failed to create log pipe");
            const pid_t pid = ::fork();
            if (pid < 0) {
                ::close(fds[0]);
                ::close(fds[1]);
                return bad(q, 500, "failed to fork job process");
            }
            if (pid == 0) {
                ::setpgid(0, 0);
                ::dup2(fds[1], STDOUT_FILENO);
                ::dup2(fds[1], STDERR_FILENO);
                ::close(fds[0]);
                ::close(fds[1]);
                std::vector<char*> cargs;
                cargs.reserve(argv.size() + 1);
                for (const std::string& a : argv) cargs.push_back(const_cast<char*>(a.c_str()));
                cargs.push_back(nullptr);
                ::execvp(cargs[0], cargs.data());
                ::_exit(127);
            }
            ::close(fds[1]);
            st.has_job = true;
            st.active = true;
            st.pid = pid;
            st.id = "job-" + std::to_string(++st.seq);
            st.mode = mode;
            st.target = job_target;
            st.status = "running";
            st.stage = "starting";
            st.started_unix = (int64_t)std::time(nullptr);
            st.finished_unix = 0;
            st.exit_code = -1;
            st.lines.clear();
            const int read_fd = fds[0];
            st.reader = std::thread([&st, read_fd, pid] {
                FILE* fp = ::fdopen(read_fd, "r");
                if (fp) {
                    char buf[1024];
                    while (::fgets(buf, sizeof(buf), fp)) {
                        std::string line(buf);
                        while (!line.empty() && (line.back() == '\n' || line.back() == '\r')) line.pop_back();
                        std::lock_guard<std::mutex> lk(st.mu);
                        st.push_line_locked(line);
                    }
                    ::fclose(fp);
                } else {
                    ::close(read_fd);
                }
                int status = 0;
                ::waitpid(pid, &status, 0);
                const int rc = WIFEXITED(status) ? WEXITSTATUS(status) : -1;
                std::lock_guard<std::mutex> lk(st.mu);
                st.active = false;
                st.pid = -1;
                st.exit_code = rc;
                st.finished_unix = (int64_t)std::time(nullptr);
                if (st.status != "cancelled") {
                    st.status = (rc == 0) ? "done" : "failed";
                    if (rc == 0) st.stage = "complete";
                }
            });
        }
        if (old_reader.joinable()) old_reader.join();
        return server::HttpResponse::json_body(202, st.snapshot().dump());
    });

    /* ---- Empyrean Studio: workstation pairing script & live QoL settings ---- */
    auto sanitize_host = [](const std::string& raw) -> std::string {
        std::string out;
        out.reserve(raw.size());
        for (char ch : raw) {
            const unsigned char u = (unsigned char)ch;
            if ((u >= 'a' && u <= 'z') || (u >= 'A' && u <= 'Z') ||
                (u >= '0' && u <= '9') || ch == '.' || ch == '_' ||
                ch == ':' || ch == '[' || ch == ']' || ch == '-') {
                out.push_back(ch);
            }
        }
        return out;
    };
    auto valid_model_id = [](const std::string& s) -> bool {
        if (s.empty() || s.size() > 160 || s.find("..") != std::string::npos) return false;
        for (char ch : s) {
            const unsigned char u = (unsigned char)ch;
            if (!((u >= 'a' && u <= 'z') || (u >= 'A' && u <= 'Z') ||
                  (u >= '0' && u <= '9') || ch == '.' || ch == '_' ||
                  ch == ':' || ch == '/' || ch == '-')) return false;
        }
        return true;
    };
    auto valid_ttl = [](const std::string& s) -> bool {
        if (s == "0") return true;
        if (s.size() < 2 || s.size() > 12) return false;
        const char unit = s.back();
        if (unit != 's' && unit != 'm' && unit != 'h') return false;
        if (s[0] < '1' || s[0] > '9') return false;
        for (size_t i = 0; i + 1 < s.size(); ++i)
            if (s[i] < '0' || s[i] > '9') return false;
        return true;
    };
    auto read_file_str = [](const std::string& path, std::string* out) -> bool {
        std::ifstream f(path, std::ios::binary);
        if (!f) return false;
        std::ostringstream ss;
        ss << f.rdbuf();
        *out = ss.str();
        return true;
    };
    auto split_lines = [](const std::string& s) -> std::vector<std::string> {
        std::vector<std::string> lines;
        size_t pos = 0;
        while (pos <= s.size()) {
            const size_t nl = s.find('\n', pos);
            if (nl == std::string::npos) {
                lines.push_back(s.substr(pos));
                break;
            }
            lines.push_back(s.substr(pos, nl - pos));
            pos = nl + 1;
        }
        if (!lines.empty() && lines.back().empty() && !s.empty() && s.back() == '\n')
            lines.pop_back();
        return lines;
    };
    auto join_lines = [](const std::vector<std::string>& lines, bool trailing_nl) -> std::string {
        std::string out;
        for (size_t i = 0; i < lines.size(); ++i) {
            out += lines[i];
            if (i + 1 < lines.size() || trailing_nl) out.push_back('\n');
        }
        return out;
    };
    auto trim_ws = [](const std::string& s) -> std::string {
        size_t a = 0;
        while (a < s.size() && (s[a] == ' ' || s[a] == '\t' || s[a] == '\r')) ++a;
        size_t b = s.size();
        while (b > a && (s[b - 1] == ' ' || s[b - 1] == '\t' || s[b - 1] == '\r')) --b;
        return s.substr(a, b - a);
    };
    auto preserve_comment = [](const std::string& line) -> std::string {
        const size_t hash = line.find('#');
        if (hash == std::string::npos) return "";
        size_t ws = hash;
        while (ws > 0 && (line[ws - 1] == ' ' || line[ws - 1] == '\t')) --ws;
        return line.substr(ws);
    };
    auto read_default_ttl = [&](const std::string& text) -> std::string {
        const auto lines = split_lines(text);
        bool in_defaults = false;
        for (const auto& l : lines) {
            if (!l.empty() && l[0] != ' ' && l[0] != '\t' && l[0] != '#') {
                in_defaults = (trim_ws(l.substr(0, l.find('#'))) == "defaults:");
                continue;
            }
            if (!in_defaults) continue;
            const std::string t = trim_ws(l.substr(0, l.find('#')));
            if (t.rfind("ttl:", 0) == 0) return trim_ws(t.substr(4));
        }
        return "0";
    };
    auto replace_default_ttl = [&](const std::string& text, const std::string& new_ttl,
                                   std::string* out) -> bool {
        auto lines = split_lines(text);
        const bool trailing_nl = !text.empty() && text.back() == '\n';
        int defaults_idx = -1;
        bool in_defaults = false;
        bool replaced = false;
        for (size_t i = 0; i < lines.size(); ++i) {
            const auto& l = lines[i];
            if (!l.empty() && l[0] != ' ' && l[0] != '\t' && l[0] != '#') {
                const std::string head = trim_ws(l.substr(0, l.find('#')));
                if (head == "defaults:") {
                    in_defaults = true;
                    defaults_idx = (int)i;
                } else {
                    in_defaults = false;
                }
                continue;
            }
            if (!in_defaults) continue;
            const std::string t = trim_ws(l.substr(0, l.find('#')));
            if (t.rfind("ttl:", 0) == 0) {
                lines[i] = "  ttl: " + new_ttl + preserve_comment(l);
                replaced = true;
                break;
            }
        }
        if (!replaced) {
            if (defaults_idx >= 0) {
                lines.insert(lines.begin() + defaults_idx + 1, "  ttl: " + new_ttl);
            } else {
                lines.push_back("");
                lines.push_back("defaults:");
                lines.push_back("  ttl: " + new_ttl);
            }
        }
        *out = join_lines(lines, trailing_nl);
        return true;
    };
    auto set_model_yaml_key = [&](const std::string& text, const std::string& model_id,
                                  const std::string& yaml_key, const std::string& value_str,
                                  bool remove_key, std::string* out) -> bool {
        auto lines = split_lines(text);
        const bool trailing_nl = !text.empty() && text.back() == '\n';
        bool in_models = false;
        bool in_target = false;
        int target_idx = -1;
        int key_idx = -1;
        for (size_t i = 0; i < lines.size(); ++i) {
            const auto& l = lines[i];
            if (!l.empty() && l[0] != ' ' && l[0] != '\t' && l[0] != '#') {
                in_models = (trim_ws(l.substr(0, l.find('#'))) == "models:");
                in_target = false;
                continue;
            }
            if (!in_models) continue;
            const std::string code = l.substr(0, l.find('#'));
            const std::string t = trim_ws(code);
            if (t.empty()) continue;
            if (l.size() >= 2 && l[0] == ' ' && l[1] == ' ' && (l.size() == 2 || l[2] != ' ')) {
                if (in_target) break;
                if (t == model_id + ":") {
                    in_target = true;
                    target_idx = (int)i;
                }
                continue;
            }
            if (!in_target) continue;
            if (l.size() >= 4 && l.substr(0, 4) == "    " && (l.size() == 4 || l[4] != ' ')) {
                if (t.rfind(yaml_key + ":", 0) == 0) {
                    key_idx = (int)i;
                    break;
                }
            }
        }
        if (target_idx < 0) return false;
        if (remove_key) {
            if (key_idx >= 0) lines.erase(lines.begin() + key_idx);
        } else if (key_idx >= 0) {
            lines[(size_t)key_idx] = "    " + yaml_key + ": " + value_str + preserve_comment(lines[(size_t)key_idx]);
        } else {
            lines.insert(lines.begin() + target_idx + 1, "    " + yaml_key + ": " + value_str);
        }
        *out = join_lines(lines, trailing_nl);
        return true;
    };

    auto connect_handler = [this, guard, sanitize_host, valid_model_id](const server::HttpRequest& q) {
        if (auto g = guard(q)) return *g;
        std::string host = sanitize_host(q.header("host"));
        if (host.empty()) host = "127.0.0.1:" + std::to_string(op_.port);
        std::string xfp = q.header("x-forwarded-proto");
        std::transform(xfp.begin(), xfp.end(), xfp.begin(), [](unsigned char c) { return (char)std::tolower(c); });
        const bool is_https = (xfp == "https") ||
                              (host.size() >= 4 && host.compare(host.size() - 4, 4, ":443") == 0) ||
                              (host.size() >= 5 && host.compare(host.size() - 5, 5, ":8443") == 0) ||
                              (host.find(".ts.net") != std::string::npos);
        const std::string scheme = is_https ? "https" : "http";

        /* Default to the first concrete model id, never a role alias: a fresh fleet
         * may have no virtual pools, and its configs must name a real model. */
        std::string def_model;
        if (auto it = q.query.find("model"); it != q.query.end() && valid_model_id(it->second))
            def_model = it->second;
        if (def_model.empty()) {
            std::lock_guard<std::mutex> lk(mu_);
            if (!fc_.models.empty()) def_model = fc_.models.front().name;
        }

        std::ostringstream s;
        s << "#!/usr/bin/env bash\n"
          << "# Generated by Empyrean Fleet — pairs Hermes / OMH and OpenAI clients to this server.\n"
          << "set -euo pipefail\n\n"
          << "ROOT_URL=\"" << scheme << "://" << host << "\"\n"
          << "BASE_URL=\"${ROOT_URL}/v1\"\n"
          << "MODEL=\"" << def_model << "\"\n"
          << "LOCAL_AUX=0\n"
          << "DRY_RUN=0\n\n"
          << "while [[ $# -gt 0 ]]; do\n"
          << "  case \"$1\" in\n"
          << "    --model) MODEL=\"${2:-$MODEL}\"; shift 2 ;;\n"
          << "    --model=*) MODEL=\"${1#--model=}\"; shift ;;\n"
          << "    --local-aux) LOCAL_AUX=1; shift ;;\n"
          << "    --dry-run) DRY_RUN=1; shift ;;\n"
          << "    -h|--help)\n"
          << "      echo \"Usage: curl -fsSL ${ROOT_URL}/connect.sh | bash -s -- [--model ID] [--local-aux] [--dry-run]\"\n"
          << "      exit 0 ;;\n"
          << "    *) echo \"Unknown option: $1\" >&2; exit 1 ;;\n"
          << "  esac\n"
          << "done\n\n"
          << "echo \"Probing ${BASE_URL}/models ...\"\n"
          << "MODELS_JSON=$(curl -fsSL -m 8 \"${BASE_URL}/models\")\n"
          << "python3 - \"$MODELS_JSON\" <<'PY'\n"
          << "import json, sys\n"
          << "d = json.loads(sys.argv[1])\n"
          << "items = d.get('data') or []\n"
          << "print(f\"  Discovered {len(items)} model(s):\")\n"
          << "for m in items:\n"
          << "    ctx = m.get('max_model_len') or m.get('context_length') or 'default'\n"
          << "    print(f\"    - {m.get('id')} (ctx={ctx})\")\n"
          << "PY\n\n"
          << "python3 - \"$BASE_URL\" \"$MODEL\" \"$LOCAL_AUX\" \"$DRY_RUN\" \"$MODELS_JSON\" <<'PY'\n"
          << "import json, os, re, sys\n"
          << "base_url, model, local_aux, dry_run = sys.argv[1], sys.argv[2], sys.argv[3] == '1', sys.argv[4] == '1'\n"
          << "models_raw = json.loads(sys.argv[5]) if len(sys.argv) > 5 and sys.argv[5] else {}\n"
          << "model_items = [m for m in (models_raw.get('data') or []) if isinstance(m, dict) and m.get('id')]\n"
          << "if not model and model_items: model = str(model_items[0]['id'])\n"
          << "if not model:\n"
          << "    print('No models are configured on this server — add a model or pass --model ID.', file=sys.stderr)\n"
          << "    sys.exit(1)\n"
          << "host_port = re.sub(r'^https?://', '', base_url).split('/')[0]\n\n"
          << "def build_empyrean_block():\n"
          << "    out = [\n"
          << "        '  empyrean:\\n',\n"
          << "        '    name: Empyrean Fleet\\n',\n"
          << "        f'    base_url: {base_url}\\n',\n"
          << "        '    api_key: empyrean-keyless\\n',\n"
          << "        f'    default_model: {model}\\n',\n"
          << "        '    models_discovered: true\\n',\n"
          << "    ]\n"
          << "    if model_items:\n"
          << "        out.append('    models:\\n')\n"
          << "        for m in model_items:\n"
          << "            mid = str(m['id'])\n"
          << "            ctx = m.get('max_model_len') or m.get('context_length')\n"
          << "            if isinstance(ctx, int) and ctx > 0:\n"
          << "                out.append(f'      {mid}: {{context_length: {ctx}}}\\n')\n"
          << "            else:\n"
          << "                out.append(f'      {mid}: {{}}\\n')\n"
          << "    return out\n\n"
          << "def update_hermes_config(path):\n"
          << "    exists = os.path.isfile(path)\n"
          << "    if not exists:\n"
          << "        txt = ''.join([\n"
          << "            'model:\\n',\n"
          << "            f'  default: \"{model}\"\\n',\n"
          << "            '  provider: custom:empyrean\\n',\n"
          << "            f'  base_url: {base_url}\\n\\n',\n"
          << "            'providers:\\n',\n"
          << "        ] + build_empyrean_block())\n"
          << "    else:\n"
          << "        txt = open(path, encoding='utf-8').read()\n"
          << "        lines = txt.splitlines(True)\n"
          << "        section = None\n"
          << "        providers_idx = -1\n"
          << "        emp_start = -1\n"
          << "        emp_end = -1\n"
          << "        for i, raw in enumerate(lines):\n"
          << "            s = raw.strip()\n"
          << "            if not s or s.startswith('#'): continue\n"
          << "            if raw[0] not in (' ', '\\t'):\n"
          << "                head = s.split('#', 1)[0].strip()\n"
          << "                if emp_start >= 0 and emp_end < 0:\n"
          << "                    emp_end = i\n"
          << "                section = head[:-1] if head.endswith(':') else None\n"
          << "                if section == 'providers': providers_idx = i\n"
          << "                continue\n"
          << "            if section == 'providers':\n"
          << "                if raw.startswith('  ') and not raw.startswith('    '):\n"
          << "                    if emp_start >= 0 and emp_end < 0:\n"
          << "                        emp_end = i\n"
          << "                    if s.split('#', 1)[0].strip() == 'empyrean:':\n"
          << "                        emp_start = i\n"
          << "        if emp_start >= 0 and emp_end < 0:\n"
          << "            emp_end = len(lines)\n"
          << "        block = build_empyrean_block()\n"
          << "        if emp_start >= 0:\n"
          << "            lines[emp_start:emp_end] = block\n"
          << "        elif providers_idx >= 0:\n"
          << "            lines[providers_idx+1:providers_idx+1] = block\n"
          << "        else:\n"
          << "            if lines and not lines[-1].endswith('\\n'): lines[-1] += '\\n'\n"
          << "            lines.extend(['\\n', 'providers:\\n'] + block)\n"
          << "        model_idx = -1\n"
          << "        in_model = False\n"
          << "        in_aux = False\n"
          << "        in_aux_comp = False\n"
          << "        seen = set()\n"
          << "        for i, raw in enumerate(lines):\n"
          << "            s = raw.strip()\n"
          << "            if not s or s.startswith('#'): continue\n"
          << "            if raw[0] not in (' ', '\\t'):\n"
          << "                head = s.split('#', 1)[0].strip()\n"
          << "                in_model = (head == 'model:')\n"
          << "                if in_model: model_idx = i\n"
          << "                in_aux = (head == 'auxiliary:')\n"
          << "                in_aux_comp = False\n"
          << "                continue\n"
          << "            if in_model and raw.startswith('  ') and not raw.startswith('    '):\n"
          << "                key = raw.strip().split(':', 1)[0]\n"
          << "                if key in ('default', 'provider', 'base_url'):\n"
          << "                    val = f'\"{model}\"' if key == 'default' else ('custom:empyrean' if key == 'provider' else base_url)\n"
          << "                    lines[i] = f'  {key}: {val}\\n'\n"
          << "                    seen.add(key)\n"
          << "            if in_aux and raw.startswith('  ') and not raw.startswith('    '):\n"
          << "                in_aux_comp = (raw.strip().split('#', 1)[0].strip() == 'compression:')\n"
          << "                continue\n"
          << "            if local_aux and in_aux_comp and raw.startswith('    ') and not raw.startswith('      '):\n"
          << "                key = raw.strip().split(':', 1)[0]\n"
          << "                if key == 'provider': lines[i] = '    provider: custom:empyrean\\n'\n"
          << "                elif key == 'model': lines[i] = f'    model: {model}\\n'\n"
          << "                elif key == 'base_url': lines[i] = f'    base_url: {base_url}\\n'\n"
          << "        if model_idx >= 0:\n"
          << "            add = []\n"
          << "            if 'default' not in seen: add.append(f'  default: \"{model}\"\\n')\n"
          << "            if 'provider' not in seen: add.append('  provider: custom:empyrean\\n')\n"
          << "            if 'base_url' not in seen: add.append(f'  base_url: {base_url}\\n')\n"
          << "            if add: lines[model_idx+1:model_idx+1] = add\n"
          << "        else:\n"
          << "            lines = ['model:\\n', f'  default: \"{model}\"\\n', '  provider: custom:empyrean\\n', f'  base_url: {base_url}\\n\\n'] + lines\n"
          << "        txt = ''.join(lines)\n"
          << "    if dry_run:\n"
          << "        print(f\"  [dry-run] would update {path} -> {base_url} (provider=custom:empyrean, model={model}, models={len(model_items)}, local_aux={local_aux})\")\n"
          << "    else:\n"
          << "        os.makedirs(os.path.dirname(path), exist_ok=True)\n"
          << "        open(path, 'w', encoding='utf-8').write(txt)\n"
          << "        print(f\"  Updated {path} -> {base_url} (provider=custom:empyrean, model={model}, models={len(model_items)})\")\n\n"
          << "def strip_cache(path):\n"
          << "    if not os.path.isfile(path): return\n"
          << "    lines = open(path, encoding='utf-8').read().splitlines(True)\n"
          << "    out = []\n"
          << "    removed = 0\n"
          << "    skip_cont = False\n"
          << "    for raw in lines:\n"
          << "        if skip_cont:\n"
          << "            if raw.startswith('    '): continue\n"
          << "            skip_cont = False\n"
          << "        if raw.startswith('  ') and not raw.startswith('    ') and (f'@{base_url}' in raw or f'@{host_port}' in raw or ':8098' in raw or ':8443' in raw):\n"
          << "            removed += 1\n"
          << "            skip_cont = True\n"
          << "            continue\n"
          << "        out.append(raw)\n"
          << "    if removed:\n"
          << "        if dry_run:\n"
          << "            print(f\"  [dry-run] would clear {removed} stale entry/entries from {path}\")\n"
          << "        else:\n"
          << "            open(path, 'w', encoding='utf-8').write(''.join(out))\n"
          << "            print(f\"  Cleared {removed} stale entry/entries from {path}\")\n\n"
          << "home = os.path.expanduser('~')\n"
          << "update_hermes_config(os.path.join(home, '.hermes', 'config.yaml'))\n"
          << "strip_cache(os.path.join(home, '.hermes', 'context_length_cache.yaml'))\n"
          << "omh_dir = os.path.join(home, '.hermes', 'profiles', 'omh-tui')\n"
          << "if os.path.isdir(omh_dir):\n"
          << "    update_hermes_config(os.path.join(omh_dir, 'config.yaml'))\n"
          << "    strip_cache(os.path.join(omh_dir, 'context_length_cache.yaml'))\n"
          << "PY\n\n"
          << "echo \"\"\n"
          << "echo \"Generic client env vars:\"\n"
          << "echo \"  export OPENAI_BASE_URL=${BASE_URL}\"\n"
          << "echo \"  export OPENAI_API_KEY=empyrean-keyless\"\n"
          << "echo \"  export ANTHROPIC_BASE_URL=${ROOT_URL}\"\n";

        auto resp = server::HttpResponse::text(200, s.str());
        resp.set_header("Content-Type", "text/plain; charset=utf-8");
        return resp;
    };
    front_.route("GET", "/connect.sh", connect_handler);
    front_.route("GET", "/admin/connect.sh", connect_handler);

    front_.route("GET", "/admin/settings", [this, guard, ok, read_file_str, read_default_ttl](const server::HttpRequest& q) {
        if (auto g = guard(q)) return *g;
        std::string path;
        const char* src_env = std::getenv("EMPYREAN_FLEET_SOURCE");
        const std::string src_path = (src_env && *src_env) ? std::string(src_env) : std::string();
        bool mem_cfg = false;
        json virtuals = json::array();
        json models = json::array();
        {
            std::lock_guard<std::mutex> lk(mu_);
            path = fc_.path;
            if (!fc_.models.empty()) mem_cfg = !fc_.models.front().cfg.memory_url.empty();
            for (const VirtualEntry& v : fc_.virtuals) {
                json mems = json::array();
                for (const std::string& m : v.members) mems.push_back(m);
                virtuals.push_back({ { "id", v.name }, { "members", std::move(mems) } });
            }
            for (const ModelEntry& e : fc_.models) {
                models.push_back({
                    { "id", e.name },
                    { "max_model_len", e.cfg.max_ctx },
                    { "max_num_seqs", e.cfg.max_seqs },
                    { "gpu_memory_mib", e.cfg.gpu_memory_mib },
                    { "host_pool_mib", e.cfg.host_pool_mib },
                    { "prefix_cache_mib", e.cfg.prefix_cache_mib },
                    { "kv_cache_dtype", e.cfg.kv_cache_dtype },
                    { "placement", e.cfg.placement },
                    { "num_speculative_tokens", e.cfg.n_spec },
                    { "expert_pin_top", std::round((double)e.cfg.expert_pin_top * 100.0) / 100.0 },
                    { "temp", e.cfg.sample_temp >= 0.0f ? json(std::round((double)e.cfg.sample_temp * 100.0) / 100.0) : json(nullptr) },
                    { "top_p", e.cfg.sample_top_p >= 0.0f ? json(std::round((double)e.cfg.sample_top_p * 100.0) / 100.0) : json(nullptr) },
                    { "top_k", e.cfg.sample_top_k >= 0 ? json(e.cfg.sample_top_k) : json(nullptr) },
                    { "reasoning_effort", e.cfg.reasoning_effort },
                });
            }
        }
        std::string raw;
        const std::string ttl = read_file_str(path, &raw) ? read_default_ttl(raw) : "0";
        return ok({
            { "fleet_yaml", path },
            { "fleet_source_yaml", src_path },
            { "default_ttl", ttl },
            { "memory_configured", mem_cfg },
            { "virtuals", std::move(virtuals) },
            { "models", std::move(models) },
            { "telemetry", telemetry_.status_json() },
        });
    });

    front_.route("POST", "/admin/settings",
                 [this, guard, ok, bad, run_cmd, valid_ttl, valid_model_id, read_file_str,
                  read_default_ttl, replace_default_ttl, set_model_yaml_key](const server::HttpRequest& q) {
        if (auto g = guard(q)) return *g;
        const json body = json::parse(q.body, nullptr, false);
        if (body.is_discarded() || !body.is_object())
            return bad(q, 400, "expected a JSON object");

        auto fmt_f2 = [](double v) {
            char b[32];
            std::snprintf(b, sizeof(b), "%.2f", v);
            return std::string(b);
        };
        auto atomic_write = [](const std::string& dst, const std::string& content, std::string* err) -> bool {
            const std::string tmp = dst + ".tmp";
            {
                std::ofstream out(tmp, std::ios::binary | std::ios::trunc);
                if (!out) { if (err) *err = "could not write temp file " + tmp; return false; }
                out.write(content.data(), (std::streamsize)content.size());
                out.flush();
                if (!out) {
                    std::error_code ec;
                    std::filesystem::remove(tmp, ec);
                    if (err) *err = "failed writing temp file " + tmp;
                    return false;
                }
            }
            std::error_code ec;
            std::filesystem::rename(tmp, dst, ec);
            if (ec) {
                std::filesystem::remove(tmp, ec);
                if (err) *err = "failed replacing " + dst + ": " + ec.message();
                return false;
            }
            return true;
        };

        const bool has_ttl = body.contains("default_ttl");
        std::string new_ttl;
        if (has_ttl) {
            if (!body["default_ttl"].is_string())
                return bad(q, 400, "default_ttl must be a string (e.g. '0', '30m', '2h')");
            new_ttl = body["default_ttl"].get<std::string>();
            if (!valid_ttl(new_ttl))
                return bad(q, 400, "default_ttl must be '0' or <positive int><s|m|h>");
        }

        struct PendingEdit {
            std::string yaml_key;
            std::string value_str;
            bool remove_key = false;
        };
        std::vector<PendingEdit> edits;
        json applied_changes = json::object();
        if (has_ttl) applied_changes["default_ttl"] = new_ttl;

        const bool has_model_edits =
            body.contains("max_model_len") || body.contains("max_num_seqs") ||
            body.contains("gpu_memory_mib") || body.contains("host_pool_mib") ||
            body.contains("prefix_cache_mib") || body.contains("num_speculative_tokens") ||
            body.contains("expert_pin_top") || body.contains("temp") ||
            body.contains("top_p") || body.contains("top_k") ||
            body.contains("kv_cache_dtype") || body.contains("reasoning_effort");

        if (!has_ttl && !has_model_edits)
            return bad(q, 400, "provide default_ttl and/or model with at least one setting key");

        std::string target_model;
        if (has_model_edits) {
            if (!body.contains("model") || !body["model"].is_string())
                return bad(q, 400, "model (string) is required when changing per-model settings");
            target_model = body["model"].get<std::string>();
            if (!valid_model_id(target_model))
                return bad(q, 400, "invalid model id");

            if (body.contains("max_model_len")) {
                if (!body["max_model_len"].is_number_integer()) return bad(q, 400, "max_model_len must be an integer");
                const int64_t v = body["max_model_len"].get<int64_t>();
                if (v < 4096 || v > 262144) return bad(q, 400, "max_model_len must be between 4096 and 262144");
                edits.push_back({ "max-model-len", std::to_string(v), false });
                applied_changes["max_model_len"] = v;
            }
            if (body.contains("max_num_seqs")) {
                if (!body["max_num_seqs"].is_number_integer()) return bad(q, 400, "max_num_seqs must be an integer");
                const int64_t v = body["max_num_seqs"].get<int64_t>();
                if (v < 1 || v > 16) return bad(q, 400, "max_num_seqs must be between 1 and 16");
                edits.push_back({ "max-num-seqs", std::to_string(v), false });
                applied_changes["max_num_seqs"] = v;
            }
            if (body.contains("gpu_memory_mib")) {
                if (!body["gpu_memory_mib"].is_number_integer()) return bad(q, 400, "gpu_memory_mib must be an integer");
                const int64_t v = body["gpu_memory_mib"].get<int64_t>();
                if (v < 0 || v > 65536) return bad(q, 400, "gpu_memory_mib must be between 0 and 65536");
                edits.push_back({ "gpu-memory-mib", std::to_string(v), v == 0 });
                applied_changes["gpu_memory_mib"] = v;
            }
            if (body.contains("host_pool_mib")) {
                if (!body["host_pool_mib"].is_number_integer()) return bad(q, 400, "host_pool_mib must be an integer");
                const int64_t v = body["host_pool_mib"].get<int64_t>();
                if (v < 0 || v > 65536) return bad(q, 400, "host_pool_mib must be between 0 and 65536");
                edits.push_back({ "host-pool-mib", std::to_string(v), false });
                applied_changes["host_pool_mib"] = v;
            }
            if (body.contains("prefix_cache_mib")) {
                if (!body["prefix_cache_mib"].is_number_integer()) return bad(q, 400, "prefix_cache_mib must be an integer");
                const int64_t v = body["prefix_cache_mib"].get<int64_t>();
                if (v < 0 || v > 16384) return bad(q, 400, "prefix_cache_mib must be between 0 and 16384");
                edits.push_back({ "prefix-cache-mib", std::to_string(v), false });
                applied_changes["prefix_cache_mib"] = v;
            }
            if (body.contains("num_speculative_tokens")) {
                if (!body["num_speculative_tokens"].is_number_integer()) return bad(q, 400, "num_speculative_tokens must be an integer");
                const int64_t v = body["num_speculative_tokens"].get<int64_t>();
                if (v < -1 || v > 16) return bad(q, 400, "num_speculative_tokens must be between -1 and 16");
                edits.push_back({ "num-speculative-tokens", std::to_string(v), v < 0 });
                applied_changes["num_speculative_tokens"] = v;
            }
            if (body.contains("expert_pin_top")) {
                if (!body["expert_pin_top"].is_number()) return bad(q, 400, "expert_pin_top must be a number");
                const double v = body["expert_pin_top"].get<double>();
                if (!std::isfinite(v) || v < 0.0 || v > 1.0) return bad(q, 400, "expert_pin_top must be between 0.0 and 1.0");
                edits.push_back({ "expert-pin-top", fmt_f2(v), false });
                applied_changes["expert_pin_top"] = v;
            }
            if (body.contains("temp")) {
                if (body["temp"].is_null()) {
                    edits.push_back({ "temp", "", true });
                    applied_changes["temp"] = nullptr;
                } else {
                    if (!body["temp"].is_number()) return bad(q, 400, "temp must be a number or null");
                    const double v = body["temp"].get<double>();
                    if (!std::isfinite(v) || v < 0.0 || v > 2.0) return bad(q, 400, "temp must be between 0.0 and 2.0");
                    edits.push_back({ "temp", fmt_f2(v), false });
                    applied_changes["temp"] = v;
                }
            }
            if (body.contains("top_p")) {
                if (body["top_p"].is_null()) {
                    edits.push_back({ "top-p", "", true });
                    applied_changes["top_p"] = nullptr;
                } else {
                    if (!body["top_p"].is_number()) return bad(q, 400, "top_p must be a number or null");
                    const double v = body["top_p"].get<double>();
                    if (!std::isfinite(v) || v < 0.05 || v > 1.0) return bad(q, 400, "top_p must be between 0.05 and 1.0");
                    edits.push_back({ "top-p", fmt_f2(v), false });
                    applied_changes["top_p"] = v;
                }
            }
            if (body.contains("top_k")) {
                if (body["top_k"].is_null()) {
                    edits.push_back({ "top-k", "", true });
                    applied_changes["top_k"] = nullptr;
                } else {
                    if (!body["top_k"].is_number_integer()) return bad(q, 400, "top_k must be an integer or null");
                    const int64_t v = body["top_k"].get<int64_t>();
                    if (v < 0 || v > 200) return bad(q, 400, "top_k must be between 0 and 200");
                    edits.push_back({ "top-k", std::to_string(v), v == 0 });
                    applied_changes["top_k"] = v;
                }
            }
            if (body.contains("kv_cache_dtype")) {
                if (!body["kv_cache_dtype"].is_string()) return bad(q, 400, "kv_cache_dtype must be a string");
                const std::string v = body["kv_cache_dtype"].get<std::string>();
                if (v != "bf16" && v != "i8" && v != "i6r" && v != "i4r")
                    return bad(q, 400, "kv_cache_dtype must be one of bf16, i8, i6r, i4r");
                edits.push_back({ "kv-cache-dtype", v, false });
                applied_changes["kv_cache_dtype"] = v;
            }
            if (body.contains("reasoning_effort")) {
                if (!body["reasoning_effort"].is_string()) return bad(q, 400, "reasoning_effort must be a string");
                const std::string v = body["reasoning_effort"].get<std::string>();
                if (!v.empty() && v != "low" && v != "medium" && v != "high" && v != "xhigh")
                    return bad(q, 400, "reasoning_effort must be empty, low, medium, high, or xhigh");
                edits.push_back({ "reasoning-effort", v, v.empty() });
                applied_changes["reasoning_effort"] = v;
            }
        }

        std::string path;
        {
            std::lock_guard<std::mutex> lk(mu_);
            path = fc_.path;
        }
        std::string orig;
        if (!read_file_str(path, &orig))
            return bad(q, 500, "could not read fleet.yaml at " + path);

        std::string updated = orig;
        if (has_ttl) replace_default_ttl(updated, new_ttl, &updated);
        for (const PendingEdit& ed : edits) {
            if (!set_model_yaml_key(updated, target_model, ed.yaml_key, ed.value_str, ed.remove_key, &updated))
                return bad(q, 404, "model '" + target_model + "' not found in fleet.yaml");
        }

        const auto chk = run_cmd([this, updated, path] {
            FleetConfig nf;
            return check(updated, path, &nf);
        }, 60000);
        if (!chk.second.empty())
            return bad(q, 400, "settings refused by validator: " + chk.second);

        std::string werr;
        if (!atomic_write(path, updated, &werr))
            return bad(q, 500, werr);

        const auto rel = run_cmd([this] { return reload(); }, 3600000);
        if (!rel.second.empty()) {
            std::ofstream restore(path, std::ios::binary | std::ios::trunc);
            if (restore) restore.write(orig.data(), (std::streamsize)orig.size());
            return bad(q, 400, "reload refused (original restored): " + rel.second);
        }

        bool persisted_source = false;
        const char* src_env = std::getenv("EMPYREAN_FLEET_SOURCE");
        if (src_env && *src_env && std::string(src_env) != path) {
            const std::string spath(src_env);
            std::string src_orig;
            if (read_file_str(spath, &src_orig)) {
                std::string src_upd = src_orig;
                bool src_ok = true;
                if (has_ttl) replace_default_ttl(src_upd, new_ttl, &src_upd);
                for (const PendingEdit& ed : edits) {
                    if (!set_model_yaml_key(src_upd, target_model, ed.yaml_key, ed.value_str, ed.remove_key, &src_upd)) {
                        src_ok = false;
                        break;
                    }
                }
                std::string serr;
                if (src_ok && atomic_write(spath, src_upd, &serr)) persisted_source = true;
            }
        }

        telemetry_.record_setting_change(target_model, applied_changes);

        return ok({
            { "ok", true },
            { "reloaded", path },
            { "persisted_source", persisted_source },
            { "default_ttl", read_default_ttl(updated) },
            { "changes", std::move(applied_changes) },
        });
    });

    front_.route("GET", "/admin/telemetry", [this, guard, ok](const server::HttpRequest& q) {
        if (auto g = guard(q)) return *g;
        return ok(telemetry_.summary_json());
    });

    front_.route("POST", "/admin/telemetry", [this, guard, ok, bad](const server::HttpRequest& q) {
        if (auto g = guard(q)) return *g;
        const json body = json::parse(q.body, nullptr, false);
        if (body.is_discarded() || !body.is_object())
            return bad(q, 400, "expected a JSON object");

        if (body.contains("action") && body["action"].is_string() &&
            body["action"].get<std::string>() == "clear") {
            telemetry_.clear();
            return ok({ { "ok", true }, { "cleared", true }, { "config", telemetry_.status_json() } });
        }

        if (body.contains("feedback") && body["feedback"].is_object()) {
            const json& fb = body["feedback"];
            const std::string rating = fb.value("rating", std::string("note"));
            const std::string tag = fb.value("tag", std::string("general"));
            const std::string model = fb.value("model", std::string(""));
            const std::string note = fb.value("note", std::string(""));
            if (note.empty())
                return bad(q, 400, "feedback.note is required");
            telemetry_.record_feedback(rating, tag, model, note);
            return ok({ { "ok", true }, { "logged", true }, { "config", telemetry_.status_json() } });
        }

        std::string err;
        if (!telemetry_.configure(body, &err))
            return bad(q, 400, err);
        return ok({ { "ok", true }, { "config", telemetry_.status_json() } });
    });

    front_.route("GET", "/admin/telemetry/export", [this, guard](const server::HttpRequest& q) {
        if (auto g = guard(q)) return *g;
        const auto fit = q.query.find("format");
        if (fit != q.query.end() && fit->second == "summary") {
            auto resp = server::HttpResponse::json_body(200, telemetry_.summary_json().dump(2) + "\n");
            resp.set_header("Content-Disposition", "attachment; filename=\"empyrean-alpha-report.json\"");
            return resp;
        }
        auto resp = server::HttpResponse::text(200, telemetry_.read_raw_jsonl());
        resp.set_header("Content-Type", "application/x-ndjson; charset=utf-8");
        resp.set_header("Content-Disposition", "attachment; filename=\"empyrean-alpha-telemetry.jsonl\"");
        return resp;
    });

    front_.route("GET", "/admin/setup", [this, guard, ok, read_file_str, read_default_ttl](const server::HttpRequest& q) {
        if (auto g = guard(q)) return *g;
        const json fleet_st = status(/*probe_idle_cards=*/true);

        const auto lan = server::lan_addresses();
        json lan_arr = json::array();
        for (const std::string& a : lan) lan_arr.push_back(a);
        json allow_arr = json::array();
        for (const std::string& h : op_.allow_hosts) allow_arr.push_back(h);
        char host_buf[256] = {};
        std::string machine_host;
        if (::gethostname(host_buf, sizeof(host_buf) - 1) == 0) {
            host_buf[sizeof(host_buf) - 1] = '\0';
            machine_host = host_buf;
        }
        const bool wildcard = op_.host == "0.0.0.0" || op_.host == "::";
        json access_facts = {
            { "bind_host", op_.host },
            { "port", op_.port },
            { "wildcard", wildcard },
            { "hostname", machine_host },
            { "lan_addresses", std::move(lan_arr) },
            { "allow_hosts", std::move(allow_arr) },
        };

        std::string path;
        json settings_models = json::array();
        {
            std::lock_guard<std::mutex> lk(mu_);
            path = fc_.path;
            for (const ModelEntry& e : fc_.models) {
                settings_models.push_back({
                    { "id", e.name },
                    { "model", e.cfg.model },
                    { "max_model_len", e.cfg.max_ctx },
                    { "placement", e.cfg.placement },
                    { "kv_cache_dtype", e.cfg.kv_cache_dtype },
                });
            }
        }
        std::string raw;
        const std::string ttl = read_file_str(path, &raw) ? read_default_ttl(raw) : "0";
        return ok(build_setup_report(fleet_st, access_facts, settings_models, telemetry_.status_json(), ttl));
    });

    front_.route("POST", "/admin/setup/wire", [this, guard, ok, bad](const server::HttpRequest& q) {
        if (auto g = guard(q)) return *g;
        const json body = json::parse(q.body, nullptr, false);
        if (body.is_discarded() || !body.is_object())
            return bad(q, 400, "expected a JSON object");

        json models_list = json::array();
        {
            std::lock_guard<std::mutex> lk(mu_);
            for (const ModelEntry& e : fc_.models) {
                models_list.push_back({
                    { "id", e.name },
                    { "max_model_len", e.cfg.max_ctx },
                    { "context_length", e.cfg.max_ctx },
                });
            }
            for (const VirtualEntry& v : fc_.virtuals) {
                int64_t ctx = 0;
                for (const std::string& mem : v.members) {
                    for (const ModelEntry& e : fc_.models) {
                        if (e.name == mem && e.cfg.max_ctx > ctx) ctx = e.cfg.max_ctx;
                    }
                }
                if (ctx > 0)
                    models_list.push_back({ { "id", v.name }, { "max_model_len", ctx }, { "context_length", ctx } });
                else
                    models_list.push_back({ { "id", v.name } });
            }
        }
        const std::string default_base = "http://127.0.0.1:" + std::to_string(op_.port) + "/v1";
        const json res = wire_local_harnesses(body, models_list, default_base);
        if (!res.value("ok", false))
            return bad(q, 400, res.value("error", std::string("failed wiring harnesses")));
        if (!res.value("dry_run", false)) {
            telemetry_.record_setting_change("", { { "setup_wired", res["results"] } });
        }
        return ok(res);
    });

    front_.route("POST", "/admin/setup/apply",
                 [this, guard, ok, bad, run_cmd, read_file_str, read_default_ttl, replace_default_ttl](const server::HttpRequest& q) {
        if (auto g = guard(q)) return *g;
        const json body = json::parse(q.body, nullptr, false);
        if (body.is_discarded() || !body.is_object())
            return bad(q, 400, "expected a JSON object");

        std::string path;
        {
            std::lock_guard<std::mutex> lk(mu_);
            path = fc_.path;
        }
        std::string raw;
        std::string current_ttl = read_file_str(path, &raw) ? read_default_ttl(raw) : "0";
        json changes = json::object();

        if (body.value("apply_ttl", false) && current_ttl != "0") {
            std::string updated = raw;
            replace_default_ttl(updated, "0", &updated);
            const auto chk = run_cmd([this, updated, path] {
                FleetConfig nf;
                return check(updated, path, &nf);
            }, 60000);
            if (!chk.second.empty())
                return bad(q, 400, "TTL update refused by validator: " + chk.second);
            const std::string tmp = path + ".tmp";
            {
                std::ofstream out(tmp, std::ios::binary | std::ios::trunc);
                if (!out) return bad(q, 500, "could not write temp file " + tmp);
                out.write(updated.data(), (std::streamsize)updated.size());
                out.flush();
            }
            std::error_code ec;
            std::filesystem::rename(tmp, path, ec);
            if (ec) {
                std::filesystem::remove(tmp, ec);
                return bad(q, 500, "failed replacing fleet.yaml: " + ec.message());
            }
            const auto rel = run_cmd([this] { return reload(); }, 3600000);
            if (!rel.second.empty()) {
                std::ofstream restore(path, std::ios::binary | std::ios::trunc);
                if (restore) restore.write(raw.data(), (std::streamsize)raw.size());
                return bad(q, 400, "reload refused (original restored): " + rel.second);
            }
            const char* src_env = std::getenv("EMPYREAN_FLEET_SOURCE");
            if (src_env && *src_env && std::string(src_env) != path) {
                const std::string spath(src_env);
                std::string src_orig;
                if (read_file_str(spath, &src_orig)) {
                    std::string src_upd = src_orig;
                    replace_default_ttl(src_upd, "0", &src_upd);
                    const std::string stmp = spath + ".tmp";
                    {
                        std::ofstream sout(stmp, std::ios::binary | std::ios::trunc);
                        if (sout) {
                            sout.write(src_upd.data(), (std::streamsize)src_upd.size());
                            sout.flush();
                        }
                    }
                    std::filesystem::rename(stmp, spath, ec);
                }
            }
            current_ttl = "0";
            changes["default_ttl"] = "0";
        }

        if (body.value("enable_telemetry", false)) {
            std::string terr;
            telemetry_.configure({ { "enabled", true } }, &terr);
            changes["telemetry_enabled"] = true;
        }

        json st = load_setup_state();
        if (body.value("apply_ttl", false) || body.value("enable_telemetry", false))
            st["applied_defaults"] = true;
        if (body.contains("completed") && body["completed"].is_boolean()) {
            const bool done = body["completed"].get<bool>();
            st["completed"] = done;
            if (done) {
                const std::time_t now = std::time(nullptr);
                std::tm utc{};
                gmtime_r(&now, &utc);
                char buf[64];
                std::snprintf(buf, sizeof(buf), "%04d-%02d-%02dT%02d:%02d:%02dZ",
                              utc.tm_year + 1900, utc.tm_mon + 1, utc.tm_mday,
                              utc.tm_hour, utc.tm_min, utc.tm_sec);
                st["completed_at"] = std::string(buf);
            }
        } else if (body.value("mark_complete", false)) {
            st["completed"] = true;
            const std::time_t now = std::time(nullptr);
            std::tm utc{};
            gmtime_r(&now, &utc);
            char buf[64];
            std::snprintf(buf, sizeof(buf), "%04d-%02d-%02dT%02d:%02d:%02dZ",
                          utc.tm_year + 1900, utc.tm_mon + 1, utc.tm_mday,
                          utc.tm_hour, utc.tm_min, utc.tm_sec);
            st["completed_at"] = std::string(buf);
            changes["setup_completed"] = true;
        }
        save_setup_state(st, nullptr);
        if (!changes.empty()) telemetry_.record_setting_change("", changes);

        return ok({
            { "ok", true },
            { "state", std::move(st) },
            { "default_ttl", current_ttl },
            { "telemetry", telemetry_.status_json() },
        });
    });
}

void Fleet::loop() {
    std::vector<std::string> waiting;   /* demanded while busy: asked again each round */
    while (!g_stop.load() && !front_.stopping()) {
        std::deque<std::function<void(bool)>> cmds;
        std::vector<std::string> want;
        {
            std::unique_lock<std::mutex> lk(mu_);
            cv_.wait_for(lk, std::chrono::milliseconds(100), [&] {
                return !cmds_.empty() || !demands_.empty() || g_stop.load() || g_hup.load();
            });
            cmds.swap(cmds_);
            want.swap(demands_);
        }
        if (g_hup.exchange(false)) {
            const std::string r = reload();
            if (!r.empty()) RAD_ERR("reload refused: %s", r.c_str());
        }
        for (auto& f : cmds) f(true);
        for (const std::string& n : waiting)
            if (std::find(want.begin(), want.end(), n) == want.end()) want.push_back(n);
        waiting.clear();
        for (const std::string& n : dropped_) want.erase(std::remove(want.begin(), want.end(), n), want.end());
        dropped_.clear();
        for (const std::string& n : want) {
            if (g_stop.load()) break;
            Model* m = find(n);
            if (!m) continue;
            const int op = m->op.load();
            if (op == kLoad || op == kRestore) continue;
            if (op != kIdle) {
                /* Mid-park (kEvict/kYield) or mid-unload (kUnload): m->engine is still non-null
                 * and !m->parked until the op finishes, so keep the demand queued instead of
                 * silently dropping single-shot /load, /pin, or together-partner wakeups. */
                waiting.push_back(n);
                continue;
            }
            bool has_engine = false, is_parked = false;
            {
                std::lock_guard<std::mutex> lk(mu_);
                has_engine = m->engine != nullptr;
                is_parked = m->parked;
            }
            if (has_engine && !is_parked) continue;   /* serving already */
            /* Every model's work runs on its own worker: a restore never waits behind a load. */
            if (!start_op(*m, has_engine && is_parked ? kRestore : kLoad)) waiting.push_back(n);
        }
        for (auto& m : models_) {
            if (m->op.load() == kIdle && m->worker.joinable()) m->worker.join();
            if (std::unique_lock<std::mutex> slk(m->spill_mu, std::try_to_lock); slk.owns_lock() &&
                m->spill.joinable() && m->spill_end && m->spill_end->load())
                m->spill.join();
        }
        reap();
        ttl_tick();
        /* A request for a warm model makes it an ordinary one. */
        for (auto& m : models_)
            if (m->warm.load()) {
                const server::Front::Activity a = front_.activity(m->entry.name);
                if (a.leases > 0 || a.waiting > 0 || a.uses != m->warm_uses) m->warm.store(false);
            }
        warm_tick();
        fill_tick();
        promote_tick();
        xflex_tick();
        pool_tick();
    }
    std::deque<std::function<void(bool)>> leftover;
    {
        std::lock_guard<std::mutex> lk(mu_);
        loop_stopped_ = true;
        leftover.swap(cmds_);
    }
    for (auto& f : leftover) f(false);
}

void Fleet::stop_all() {
    /* Signal the front to unblock any threads waiting in Front::lease() / partner_candidates()
     * before joining model serve threads (whose detach() waits for active request leases). */
    front_.begin_stop();
    for (auto& m : models_) {
        while (m->op.load() != kIdle) std::this_thread::sleep_for(std::chrono::milliseconds(20));
        if (m->worker.joinable()) m->worker.join();
        join_spill(*m);
    }
    for (auto& m : models_)
        if (m->engine) m->engine->request_stop(fc_.drain_timeout_ms);
    for (auto& m : models_)
        if (m->serve.joinable()) m->serve.join();
    front_.stop();
    /* Reverse load order: a later engine may share the plugin set an earlier one loaded. */
    std::vector<Model*> order;
    for (auto& m : models_)
        if (m->engine) order.push_back(m.get());
    std::sort(order.begin(), order.end(), [](Model* a, Model* b) { return a->seq > b->seq; });
    for (Model* m : order) {
        std::lock_guard<std::mutex> lk(mu_);
        m->engine.reset();
    }
    sweep_buffers_keep(false);
}

int Fleet::run() {
    /* A fleet process may span multiple GPU architectures (e.g. RDNA4 for prefill and Vega 20 for
     * decode, or an APU iGPU alongside a dGPU). Each individual engine still enforces a single
     * homogeneous architecture across its own TP ranks (Engine::start and Fleet::choose_cards).
     * Integrated GPUs stay available for explicit `models.NAME.cards` pinning, while unpinned
     * models auto-place only onto discrete cards whenever discrete cards are present. */
    std::vector<int> usable;
    if (Engine::usable_cards(&usable, -1, /*all_arches=*/true) < 0) {
        RAD_ERR("no usable card");
        return 1;
    }
    card_arch_.clear();
    card_name_.clear();
    card_vram_.clear();
    for (int c : usable) {
        RadDeviceProps p{};
        if (rad_dev_props(c, &p) == RAD_OK) {
            card_arch_[c] = p.arch;
            card_name_[c] = p.name;
            card_vram_[c] = p.vram_bytes;
        }
    }
    cards_ = usable;
    if (!fc_.cards.empty()) {
        cards_.clear();
        for (int c : fc_.cards) {
            if (std::find(usable.begin(), usable.end(), c) == usable.end()) {
                RAD_ERR("%s: cards lists %d, which is not a usable card here",
                        fc_.path.c_str(), c);
                return 2;
            }
            cards_.push_back(c);
        }
    }
    auto_cards_.clear();
    if (!fc_.cards.empty()) {
        auto_cards_ = cards_;
    } else {
        for (int c : cards_)
            if (!dev_integrated(c)) auto_cards_.push_back(c);
        if (auto_cards_.empty()) auto_cards_ = cards_;
    }
    for (const auto& [c, mib] : fc_.card_headroom_mib) {
        if (std::find(cards_.begin(), cards_.end(), c) == cards_.end()) {
            RAD_ERR("%s: memory.card-headroom-mib names card %d, which is not a card this fleet "
                    "uses", fc_.path.c_str(), c);
            return 2;
        }
        RAD_INFO("fleet: card %d keeps %lld MiB free (memory.card-headroom-mib)", c, (long long)mib);
    }
    for (const ModelEntry& e : fc_.models) {
        for (int c : e.cards)
            if (std::find(cards_.begin(), cards_.end(), c) == cards_.end()) {
                RAD_ERR("models.%s: cards lists %d, which is not a usable card here",
                        e.name.c_str(), c);
                return 2;
            }
        const std::vector<int>& avail = e.cards.empty() ? default_cards() : e.cards;
        size_t max_same_arch = 0;
        for (const auto& grp : group_by_arch(avail))
            max_same_arch = std::max(max_same_arch, grp.size());
        const int tp = std::max(e.cfg.tp, 1);
        if (tp > (int)max_same_arch) {
            if (tp <= (int)avail.size())
                RAD_ERR("models.%s: tp %d needs %d cards of one GPU family; at most %zu share "
                        "a family among %s", e.name.c_str(), e.cfg.tp, tp, max_same_arch,
                        cards_str(avail).c_str());
            else
                RAD_ERR("models.%s: tp %d needs %d cards; %zu are available", e.name.c_str(),
                        e.cfg.tp, tp, avail.size());
            return 2;
        }
    }

    /* Park files a process that died left in the disk tier:
     * radiance-park-PID-N.bin (pageable chunks) and radiance-vmem-PID-N.bin (elastic ranges)
     * of a PID that no longer runs. */
    if (!fc_.disk_tier.empty()) {
        namespace fs = std::filesystem;
        std::error_code ec;
        for (const auto& f : fs::directory_iterator(fc_.disk_tier, ec)) {
            const std::string n = f.path().filename().string();
            long long pid = 0;
            if ((std::sscanf(n.c_str(), "radiance-park-%lld-", &pid) == 1 ||
                 std::sscanf(n.c_str(), "radiance-vmem-%lld-", &pid) == 1) && pid > 0 &&
                kill((pid_t)pid, 0) != 0 && errno == ESRCH)
                fs::remove(f.path(), ec);
        }
    }
    struct sigaction sa {};
    sa.sa_handler = on_stop;
    sigemptyset(&sa.sa_mask);
    sa.sa_flags = SA_RESETHAND;      /* a second one takes the default disposition and kills */
    sigaction(SIGINT,  &sa, nullptr);
    sigaction(SIGTERM, &sa, nullptr);
    struct sigaction sh {};
    sh.sa_handler = on_hup;
    sigemptyset(&sh.sa_mask);
    sigaction(SIGHUP, &sh, nullptr);

    /* Several models share the log: each line carries the model it is about. */
    if (fc_.models.size() > 1) log_model_tags(true);

    /* Pinned models, models with `preload: true`, and the lone model of a one-model file (unless
     * `preload: false`) load before the listener opens; every other model loads on demand. */
    std::vector<std::string> preload;
    for (const ModelEntry& e : fc_.models) {
        const bool required = e.preloads(fc_.models.size());
        front_.add(e.name, e.aliases, fc_.load_timeout_ms, required, {},
                   e.cfg.control_vector_slots > 0, e.cfg.max_ctx, false, e.capabilities,
                   e.cfg.lora, e.metadata);
        front_.seed_caps(e.name, caps_cache_.recall(e));
        if (required) preload.push_back(e.name);
    }
    /* Virtual ids (docs/MULTIMODEL.md §8.5) join after the models: their members must be entries
     * too, and a virtual name of its own loads nothing until a request routes through it. */
    for (const VirtualEntry& v : fc_.virtuals) {
        front_.add(v.name, v.aliases, fc_.load_timeout_ms, false, v.members, false, 0, v.balance,
                   {}, {}, v.metadata);
        front_.set_spill(v.name, v.spill);
    }
    front_.set_demand([this](const std::string& n) { demand(n); });
    front_.set_caps_learnt([this](const std::string& n, const std::string& caps) {
        caps_cache_.remember(n, caps);
    });
    /* The guarded routes wake models only for callers their own handlers would admit: the same
     * operator_ok predicate add_routes' guard reads, keyed deployments always. */
    front_.set_operator_rule([this](const server::HttpRequest& q) { return operator_ok(q); });
    front_.set_describe([this](const std::string& n) { return describe(n); });
    front_.set_progress_hook([this](const std::string& n) { return load_progress_text(n); });
    front_.set_metrics([this] { return metrics(); });
    add_routes();
    const std::vector<int> qcards = startup_queue_cards();
    RAD_INFO("fleet: %zu model(s) on card(s) %s; queue-reserve %d hardware queue(s) (%s of a card, "
             "offload leaves %d) on card(s) %s; %s",
             fc_.models.size(), cards_str(cards_).c_str(), queue_reserve_,
             humanb((int64_t)queue_reserve_ * kQueueBytes).c_str(), queue_keep_,
             cards_str(qcards).c_str(),
             preload.empty() ? "each loads when a request first names it"
                             : (std::to_string(preload.size()) + " load now, the rest on demand").c_str());

    {
        std::lock_guard<std::recursive_mutex> room(room_mu_);
        reopen_queues(qcards);
    }
    sweep_buffers_keep(fc_.keep_sweep_buffers_enabled());

    size_t up = 0;
    for (const std::string& n : preload) {
        if (g_stop.load()) break;
        Model* m = find(n);
        if (!m) continue;
        m->op.store(kLoad);
        load_op(*m);
        m->op.store(kIdle);
        if (m->engine) ++up;
    }
    if (g_stop.load() || (!preload.empty() && up == 0)) {
        if (!g_stop.load()) RAD_ERR("no model started");
        stop_all();
        return g_stop.load() ? 0 : 1;
    }

    /* §8.6: the rest load in the background, lowest priority first (later in the file first among
     * equals), so the models that matter most are the ones still on the cards at the end. */
    if (fc_.warm_up && models_.size() > 1) {
        std::vector<size_t> order;
        for (size_t i = 0; i < models_.size(); ++i)
            if (!models_[i]->entry.pin &&
                models_[i]->entry.preload != ModelEntry::Preload::No &&
                !models_[i]->engine)
                order.push_back(i);
        std::stable_sort(order.begin(), order.end(), [&](size_t a, size_t b) {
            const int pa = models_[a]->entry.priority, pb = models_[b]->entry.priority;
            return pa != pb ? pa < pb : a > b;
        });
        std::lock_guard<std::mutex> lk(mu_);
        for (size_t i : order) warm_.push_back(models_[i]->entry.name);
    }

    std::atomic<int> listen_rc{RAD_OK};
    std::thread listener([this, &listen_rc] {
        listen_rc.store(front_.run());
        if (listen_rc.load() < 0) g_stop.store(true);
    });
    std::thread history([this] { history_loop(); });
    loop();
    RAD_INFO("stopping: draining in-flight requests");
    onboard_state().cancel_and_join();
    if (history.joinable()) history.join();
    stop_all();
    if (listener.joinable()) listener.join();
    return listen_rc.load() < 0 ? 1 : 0;
}

}  // namespace

int run(FleetConfig& fc) {
    Fleet f(std::move(fc));
    return f.run();
}

}  // namespace rad::fleet
