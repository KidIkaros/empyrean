/* rad-membw -- measure effective device memory copy bandwidth on the active card.
 *
 * A large device-to-device copy (read + write) timed through the device layer's
 * own stream, median of several batches. This is the measured bandwidth the
 * hill-climber's ceiling arithmetic should use instead of a spec-sheet number.
 *
 * usage: rad-membw [--device N] [--mib N] [--reps N] [--copies N] [--json]
 */
#include "rad_device.h"

#include <algorithm>
#include <chrono>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <string>
#include <vector>

namespace {
constexpr int64_t kMiB = 1024 * 1024;

std::string json_escape(const std::string& s) {
    std::string out;
    for (char c : s) {
        if (c == '"' || c == '\\') { out.push_back('\\'); out.push_back(c); }
        else if (c == '\n') out += "\\n";
        else if (c == '\r') out += "\\r";
        else if (c == '\t') out += "\\t";
        else if ((unsigned char)c < 0x20) out.push_back(' ');
        else out.push_back(c);
    }
    return out;
}

double median_of(std::vector<double> v) {
    if (v.empty()) return 0.0;
    std::sort(v.begin(), v.end());
    const size_t n = v.size();
    return n % 2 ? v[n / 2] : 0.5 * (v[n / 2 - 1] + v[n / 2]);
}

void usage() {
    std::printf(
        "rad-membw -- measure effective device memory copy bandwidth\n"
        "\n"
        "usage: rad-membw [options]\n"
        "\n"
        "      --device N   card to measure (default 0)\n"
        "      --mib N      buffer size in MiB (default 256; reduced when free VRAM is tight)\n"
        "      --reps N     timed batches, median reported (default 8)\n"
        "      --copies N   device-to-device copies per batch (default 8)\n"
        "      --json       print one JSON object\n");
}
}  // namespace

int main(int argc, char** argv) {
    int device = 0;
    int mib = 256;
    int reps = 8;
    int copies = 8;
    bool json = false;
    for (int i = 1; i < argc; ++i) {
        const std::string a = argv[i];
        auto next_int = [&](const char* flag) -> int {
            if (i + 1 >= argc) { std::fprintf(stderr, "rad-membw: %s needs a value\n", flag); std::exit(2); }
            return std::atoi(argv[++i]);
        };
        if (a == "--device") device = next_int("--device");
        else if (a == "--mib") mib = next_int("--mib");
        else if (a == "--reps") reps = next_int("--reps");
        else if (a == "--copies") copies = next_int("--copies");
        else if (a == "--json") json = true;
        else if (a == "-h" || a == "--help") { usage(); return 0; }
        else { std::fprintf(stderr, "rad-membw: unknown option %s\n", a.c_str()); return 2; }
    }

    auto fail = [&](const std::string& why) -> int {
        if (json) {
            std::printf("{\"ok\":false,\"error\":\"%s\"}\n", json_escape(why).c_str());
        } else {
            std::fprintf(stderr, "rad-membw: %s\n", why.c_str());
        }
        return 2;
    };

    if (mib <= 0 || reps < 1 || copies < 1) return fail("sizes and counts must be positive");
    if (rad_dev_count() < 1) return fail("no device found");
    RadDeviceProps props{};
    if (rad_dev_set(device) < 0 || rad_dev_props(device, &props) < 0)
        return fail(std::string("could not open device ") + std::to_string(device) + ": " + rad_dev_last_error());
    if (props.is_host_backend)
        return fail("no accelerator: the device layer is on the host backend");

    int64_t bytes = static_cast<int64_t>(mib) * kMiB;
    if (props.vram_free > 0) {
        const int64_t budget = props.vram_free - 64 * kMiB;
        if (budget < 32 * kMiB)
            return fail("not enough free VRAM to measure (free " + std::to_string(props.vram_free / kMiB) + " MiB)");
        bytes = std::min(bytes, (budget / 3) & ~static_cast<int64_t>(0xFFF));
    } else if (props.vram_bytes > 0) {
        bytes = std::min(bytes, (props.vram_bytes / 8) & ~static_cast<int64_t>(0xFFF));
    }
    if (bytes < 8 * kMiB) return fail("buffer would be smaller than 8 MiB; free some VRAM first");

    void* a = rad_dev_alloc(bytes, RAD_MEM_DEVICE);
    void* b = rad_dev_alloc(bytes, RAD_MEM_DEVICE);
    RadStream s = nullptr;
    auto cleanup = [&]() {
        if (s) rad_stream_destroy(s);
        if (b) rad_dev_free(b, RAD_MEM_DEVICE);
        if (a) rad_dev_free(a, RAD_MEM_DEVICE);
    };
    if (!a || !b) { cleanup(); return fail("device allocation failed: " + std::string(rad_dev_last_error())); }
    if (rad_stream_create(&s, 0) < 0) { cleanup(); return fail("stream creation failed: " + std::string(rad_dev_last_error())); }

    if (rad_memset_async(a, 1, bytes, s) < 0 || rad_memset_async(b, 2, bytes, s) < 0 ||
        rad_memcpy_async(b, a, bytes, s) < 0 || rad_stream_sync(s) < 0) {
        const std::string why = std::string("warmup copy failed: ") + rad_dev_last_error();
        cleanup();
        return fail(why);
    }

    std::vector<double> samples_gbs;
    samples_gbs.reserve(static_cast<size_t>(reps));
    for (int r = 0; r < reps; ++r) {
        const auto t0 = std::chrono::steady_clock::now();
        int rc = 0;
        for (int c = 0; c < copies; ++c) rc |= rad_memcpy_async(b, a, bytes, s);
        rc |= rad_stream_sync(s);
        const auto t1 = std::chrono::steady_clock::now();
        if (rc < 0) {
            const std::string why = std::string("copy failed: ") + rad_dev_last_error();
            cleanup();
            return fail(why);
        }
        const std::chrono::duration<double> dt = t1 - t0;
        if (dt.count() <= 0) continue;
        // A copy reads and writes the buffer; count both directions as bandwidth.
        const double bytes_moved = 2.0 * static_cast<double>(bytes) * static_cast<double>(copies);
        samples_gbs.push_back(bytes_moved / dt.count() / 1e9);
    }
    cleanup();
    if (samples_gbs.empty()) return fail("timing produced no samples");

    const double median_gbs = median_of(samples_gbs);
    if (json) {
        std::printf("{\"ok\":true,\"device\":%d,\"device_name\":\"%s\",\"arch\":\"%s\","
                    "\"buffer_bytes\":%lld,\"copies_per_rep\":%d,\"reps\":%d,"
                    "\"median_gbs\":%.2f,\"bandwidth_gbs\":%.2f,\"samples_gbs\":[",
                    device, json_escape(props.name).c_str(), json_escape(props.arch).c_str(),
                    static_cast<long long>(bytes), copies, reps, median_gbs, median_gbs);
        for (size_t i = 0; i < samples_gbs.size(); ++i)
            std::printf("%s%.2f", i ? "," : "", samples_gbs[i]);
        std::printf("]}\n");
    } else {
        std::printf("rad-membw: %.1f GB/s device copy (%s %s, %.0f MiB x %d copies, median of %d batches)\n",
                    median_gbs, props.name, props.arch, bytes / static_cast<double>(kMiB), copies, reps);
    }
    return 0;
}
