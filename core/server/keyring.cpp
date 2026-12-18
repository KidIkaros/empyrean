#include "keyring.h"

#include "../rad_internal.h"
#include "../util/json.h"
#include "sha3.h"

#include <algorithm>
#include <cerrno>
#include <chrono>
#include <cstdio>
#include <cstring>
#include <fcntl.h>
#include <sys/random.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <unistd.h>

namespace rad {
namespace server {

using json = rad::Json;

const char* key_scope_name(KeyScope s) {
    return s == KeyScope::operator_ ? "operator" : "service";
}

bool key_scope_parse(const std::string& text, KeyScope& out) {
    if (text == "operator") { out = KeyScope::operator_; return true; }
    if (text == "service")  { out = KeyScope::service;  return true; }
    return false;
}

static int64_t now_unix() {
    return std::chrono::duration_cast<std::chrono::seconds>(
               std::chrono::system_clock::now().time_since_epoch()).count();
}

/* Key material randomness: getrandom(2) first, /dev/urandom as the fallback. std::random_device
 * is deliberately not in the chain — on the platforms this engine ships to it is the same
 * urandom read with more ceremony, and a credential's entropy source should be auditable in
 * one screenful. */
static bool fill_random(uint8_t* out, size_t n) {
    size_t off = 0;
    while (off < n) {
        const ssize_t r = ::getrandom(out + off, n - off, 0);
        if (r < 0) {
            if (errno == EINTR) continue;
            break;
        }
        off += (size_t)r;
    }
    if (off == n) return true;
    const int fd = ::open("/dev/urandom", O_RDONLY | O_CLOEXEC);
    if (fd < 0) return false;
    bool ok = true;
    while (off < n) {
        const ssize_t r = ::read(fd, out + off, n - off);
        if (r < 0) {
            if (errno == EINTR) continue;
            ok = false;
            break;
        }
        if (r == 0) { ok = false; break; }
        off += (size_t)r;
    }
    ::close(fd);
    return ok;
}

/* The verification digest stored at rest: domain-separated per the evidence stack's combiner
 * discipline (labels folded into every hash application, never a bare primitive — vallum corpus
 * note 14), so a keyring digest can neither be confused with nor relocated into any other
 * construction. The label is a fixed-length constant prefix, so no byte-shifting ambiguity
 * exists between label and key. High-entropy input, one shot: no KDF machinery is needed —
 * HKDF's extraction argument applies to shared secrets in protocols, not to hashing what is
 * already uniform randomness. */
static std::string verification_digest(const std::string& key) {
    return sha3_256_hex("radiance-keyring/v1" + key);
}

std::string Keyring::generate_plaintext() {
    /* 32 bytes = 256 bits, hex-encoded. (The design note's "rad-<48 hex>, 256 bits" arithmetic
     * was off by a third — 256 bits is the intent, so the hex is 64 characters.) */
    uint8_t buf[32];
    if (!fill_random(buf, sizeof buf)) {
        RAD_WARN("keyring: getrandom and /dev/urandom both failed; cannot mint a key");
        return {};
    }
    static const char* hexd = "0123456789abcdef";
    std::string out = "rad-";
    out.reserve(4 + 64);
    for (uint8_t b : buf) {
        out += hexd[b >> 4];
        out += hexd[b & 15];
    }
    return out;
}

bool Keyring::name_valid(const std::string& name) {
    if (name.empty() || name.size() > 64) return false;
    for (const char c : name) {
        const bool ok = (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') ||
                        (c >= '0' && c <= '9') || c == '.' || c == '_' || c == '-';
        if (!ok) return false;
    }
    return true;
}


/* The ring is keyed by digest, so name lookups scan. The ring is small — a handful of keys
 * by design — and the scan's real cost was never time but duplication: five copies of this
 * loop diverging quietly is how invariant edits get missed. */
const Keyring::Record* Keyring::find_by_name_locked(const std::string& name) const {
    for (const auto& kv : by_digest_)
        if (kv.second.info.name == name) return &kv.second;
    return nullptr;
}

Keyring::Record* Keyring::find_by_name_locked(const std::string& name) {
    return const_cast<Record*>(static_cast<const Keyring*>(this)->find_by_name_locked(name));
}

Keyring::Keyring(std::string path) : path_(std::move(path)) {
    std::lock_guard<std::mutex> lk(mu_);
    load_locked();
}

void Keyring::load_locked() {
    by_digest_.clear();
    bootstrap_imported_ = false;
    loaded_corrupt_ = false;

    struct stat st{};
    if (::stat(path_.c_str(), &st) != 0) return; /* absent: an empty ring, created on mutation */
    if ((st.st_mode & 077) != 0)
        RAD_WARN("keyring: %s is group/other-readable (mode %o) — key verification material "
                 "should be 0600", path_.c_str(), (unsigned)(st.st_mode & 0777));

    std::string text;
    if (!read_file_bytes(path_, &text)) {
        RAD_WARN("keyring: %s exists but is unreadable; treating as empty", path_.c_str());
        loaded_corrupt_ = true;
        return;
    }

    json root;
    try {
        root = json::parse(text);
    } catch (const std::exception&) {
        RAD_WARN("keyring: %s is not valid json; treating as empty (moved aside on first "
                 "mutation, never silently clobbered)", path_.c_str());
        loaded_corrupt_ = true;
        return;
    }
    if (!root.is_object() || !root.contains("keys") || !root["keys"].is_array()) {
        RAD_WARN("keyring: %s has no keys array; treating as empty", path_.c_str());
        loaded_corrupt_ = true;
        return;
    }

    bootstrap_imported_ = root.contains("bootstrap_imported") && root["bootstrap_imported"].is_boolean()
                              ? (bool)root["bootstrap_imported"] : false;
    if (root.contains("bootstrap_tombstones") && root["bootstrap_tombstones"].is_array()) {
        for (const json& d : root["bootstrap_tombstones"])
            if (d.is_string()) {
                bootstrap_tombstones_[d.get<std::string>()] = true;
                bootstrap_imported_ = true;
            }
    }

    size_t dropped = 0;
    for (const json& k : root["keys"]) {
        try {
            Record rec;
            rec.info.name = k.at("name").get<std::string>();
            rec.digest_hex = k.at("sha3-256").get<std::string>();
            const std::string scope_text = k.at("scope").get<std::string>();
            if (!key_scope_parse(scope_text, rec.info.scope)) {
                ++dropped;
                continue;
            }
            if (!name_valid(rec.info.name) || rec.digest_hex.size() != 64) {
                ++dropped;
                continue;
            }
            rec.info.created_unix = k.contains("created") && k["created"].is_number()
                                        ? k["created"].get<int64_t>() : 0;
            rec.info.last_used_unix = k.contains("last_used") && k["last_used"].is_number()
                                          ? k["last_used"].get<int64_t>() : 0;
            by_digest_[rec.digest_hex] = rec;
        } catch (const std::exception&) {
            ++dropped;
        }
    }
    if (dropped)
        RAD_WARN("keyring: %zu malformed entr%s in %s ignored", dropped,
                 dropped == 1 ? "y" : "ies", path_.c_str());
}

bool Keyring::persist_locked() {
    json keys = json::array();
    for (const auto& kv : by_digest_) {
        const Record& rec = kv.second;
        json k;
        k["name"] = rec.info.name;
        k["scope"] = key_scope_name(rec.info.scope);
        k["sha3-256"] = rec.digest_hex;
        k["created"] = rec.info.created_unix;
        k["last_used"] = rec.info.last_used_unix;
        keys.push_back(k);
    }
    json tomb = json::array();
    for (const auto& kv : bootstrap_tombstones_) tomb.push_back(kv.first);
    json root;
    root["version"] = 1;
    root["bootstrap_imported"] = bootstrap_imported_;
    root["bootstrap_tombstones"] = tomb;
    root["keys"] = keys;

    if (loaded_corrupt_) {
        /* Never overwrite evidence: the corrupt original moves aside exactly once. */
        const std::string aside = path_ + ".corrupt-" + std::to_string((long long)now_unix());
        if (::rename(path_.c_str(), aside.c_str()) == 0)
            RAD_WARN("keyring: corrupt %s moved aside to %s", path_.c_str(), aside.c_str());
        loaded_corrupt_ = false;
    }

    if (write_file_atomic(path_, root.dump(2) + "\n", 0600) != RAD_OK) {
        RAD_WARN("keyring: persisting %s failed: %s", path_.c_str(), std::strerror(errno));
        return false;
    }
    return true;
}

std::optional<KeyInfo> Keyring::authenticate(const std::string& presented) {
    if (presented.empty()) return std::nullopt;
    const std::string digest = verification_digest(presented);
    std::lock_guard<std::mutex> lk(mu_);
    const auto it = by_digest_.find(digest);
    if (it == by_digest_.end()) return std::nullopt;
    it->second.info.last_used_unix = now_unix();
    return it->second.info;
}

std::optional<CreatedKey> Keyring::create_locked(const std::string& name, KeyScope scope,
                                                 std::string* err) {
    if (!name_valid(name)) {
        if (err) *err = "key names are 1-64 characters of [A-Za-z0-9._-]";
        return std::nullopt;
    }
    if (find_by_name_locked(name)) {
        if (err) *err = "a key named '" + name + "' already exists";
        return std::nullopt;
    }
    /* The ring's first key is always operator scope: a service-first ring would make remote
     * administration impossible short of editing the file on the box — a lockout minted by
     * the very API meant to prevent one. */
    if (by_digest_.empty() && scope != KeyScope::operator_) {
        if (err)
            *err = "the ring's first key must be operator scope — mint the operator key first, "
                   "then service keys under it";
        return std::nullopt;
    }

    const std::string plaintext = generate_plaintext();
    if (plaintext.empty()) {
        if (err) *err = "entropy source unavailable";
        return std::nullopt;
    }
    Record rec;
    rec.info.name = name;
    rec.info.scope = scope;
    rec.info.created_unix = now_unix();
    rec.digest_hex = verification_digest(plaintext);
    by_digest_[rec.digest_hex] = rec;

    if (!persist_locked()) {
        by_digest_.erase(rec.digest_hex);
        if (err) *err = "persisting the keyring failed";
        return std::nullopt;
    }
    return CreatedKey{rec.info, plaintext};
}

std::optional<CreatedKey> Keyring::create(const std::string& name, KeyScope scope,
                                          std::string* err) {
    std::lock_guard<std::mutex> lk(mu_);
    return create_locked(name, scope, err);
}

Keyring::RevokeOutcome Keyring::revoke(const std::string& name, std::string* err) {
    std::lock_guard<std::mutex> lk(mu_);
    Record* rec = find_by_name_locked(name);
    if (!rec) {
        if (err) *err = "no key named '" + name + "'";
        return RevokeOutcome::absent;
    }
    if (by_digest_.size() == 1) {
        if (err)
            *err = "'" + name + "' is the ring's last key — emptying the ring would "
                   "fail the deployment open. Create its replacement first, then "
                   "revoke; retiring the ring itself is deleting the file on the box.";
        return RevokeOutcome::invariant_refused;
    }
    /* The operator-presence invariant: a ring without an operator key is a deployment
     * no one can administer short of the file. Service keys may come and go; the last
     * operator key may not. */
    if (rec->info.scope == KeyScope::operator_) {
        size_t operators = 0;
        for (const auto& kv : by_digest_)
            if (kv.second.info.scope == KeyScope::operator_) ++operators;
        if (operators == 1) {
            if (err)
                *err = "'" + name + "' is the ring's last operator key — revoking it "
                       "would end remote administration. Create its operator-scope "
                       "replacement first, then revoke.";
            return RevokeOutcome::invariant_refused;
        }
    }
    const std::string digest = rec->digest_hex;
    const Record snapshot = *rec;
    by_digest_.erase(digest);
    if (!persist_locked()) {
        /* The write failed: the revocation did not reach the disk. Restore the in-memory
         * record so memory and file agree — a half-applied revocation is the worst state. */
        by_digest_[digest] = snapshot;
        if (err) *err = "persisting the keyring failed — the key is unchanged";
        return RevokeOutcome::io_error;
    }
    return RevokeOutcome::ok;
}

std::optional<CreatedKey> Keyring::rotate(const std::string& name, std::string* err) {
    std::lock_guard<std::mutex> lk(mu_);
    Record* hit = find_by_name_locked(name);
    if (!hit) {
        if (err) *err = "no key named '" + name + "'";
        return std::nullopt;
    }
    const KeyScope scope = hit->info.scope;
    const std::string old_digest = hit->digest_hex;
    const Record old_rec = *hit;

    const std::string plaintext = generate_plaintext();
    if (plaintext.empty()) {
        if (err) *err = "entropy source unavailable";
        return std::nullopt;
    }
    Record rec;
    rec.info.name = name;
    rec.info.scope = scope;
    rec.info.created_unix = now_unix();
    rec.digest_hex = verification_digest(plaintext);

    /* The atomicity story: both the erase and the insert land in one persist, so observers see
     * the old key or the new key, never neither and never both — a failed persist rolls the
     * in-memory map back to match the untouched file. */
    by_digest_.erase(old_digest);
    by_digest_[rec.digest_hex] = rec;
    if (!persist_locked()) {
        by_digest_.erase(rec.digest_hex);
        by_digest_[old_digest] = old_rec;
        if (err) *err = "persisting the keyring failed — the old key is unchanged";
        return std::nullopt;
    }
    return CreatedKey{rec.info, plaintext};
}

std::vector<KeyInfo> Keyring::list() const {
    std::lock_guard<std::mutex> lk(mu_);
    std::vector<KeyInfo> out;
    out.reserve(by_digest_.size());
    for (const auto& kv : by_digest_) out.push_back(kv.second.info);
    /* Hash-map order is noise in every client that prints this — sort by birth, then name,
     * so the list reads as the ring's history. */
    std::sort(out.begin(), out.end(), [](const KeyInfo& a, const KeyInfo& b) {
        return a.created_unix != b.created_unix ? a.created_unix < b.created_unix
                                                : a.name < b.name;
    });
    return out;
}

bool Keyring::has(const std::string& name) const {
    std::lock_guard<std::mutex> lk(mu_);
    return find_by_name_locked(name) != nullptr;
}

size_t Keyring::size() const {
    std::lock_guard<std::mutex> lk(mu_);
    return by_digest_.size();
}

bool Keyring::import_bootstrap(const std::string& plaintext_key, KeyScope scope) {
    if (plaintext_key.empty()) return false;
    std::lock_guard<std::mutex> lk(mu_);
    const std::string digest = verification_digest(plaintext_key);
    /* The per-digest tombstone is the whole semantics: a revoked bootstrap key's digest stays
     * tombstoned forever, so it can never resurrect at a restart — while a rotated config key
     * arrives under a digest the ring has never tombstoned and imports as it should. */
    if (bootstrap_tombstones_.count(digest)) return false;
    if (by_digest_.count(digest)) {
        /* Already a live ring entry under whatever name: tombstone it so a future revocation
         * sticks, but do not duplicate it under a second label. */
        bootstrap_tombstones_[digest] = true;
        bootstrap_imported_ = true;
        persist_locked();
        return false;
    }

    const auto name_taken = [this](const std::string& n) { return find_by_name_locked(n) != nullptr; };
    std::string name = "bootstrap";
    for (int i = 2; name_taken(name) && i < 100; i++) name = "bootstrap-" + std::to_string(i);
    if (name_taken(name)) {
        RAD_WARN("keyring: a hundred bootstrap-N labels are taken — the configuration key "
                 "cannot import this boot; the ring contents want an operator's eye");
        return false;
    }

    Record rec;
    rec.info.name = name;
    rec.info.scope = scope;
    rec.info.created_unix = now_unix();
    rec.digest_hex = digest;
    by_digest_[rec.digest_hex] = rec;
    bootstrap_tombstones_[digest] = true;
    bootstrap_imported_ = true;

    /* Unlike the admin mutations, bootstrap import keeps the in-memory record even when the
     * write fails: there is no caller to report the error to, and the alternative — a static
     * key that silently stops working because the state directory is read-only — is a remote
     * lockout. The warning says what happened; the key works for the process's life. */
    if (!persist_locked())
        RAD_WARN("keyring: bootstrap import could not persist to %s — the key works this "
                 "session only, and revocation cannot outlive a restart until the path is "
                 "writable", path_.c_str());
    return true;
}

bool Keyring::bootstrap_imported() const {
    std::lock_guard<std::mutex> lk(mu_);
    return bootstrap_imported_;
}

bool Keyring::loaded_corrupt() const {
    std::lock_guard<std::mutex> lk(mu_);
    return loaded_corrupt_;
}

std::string keyring_default_dir() {
    if (const char* p = ::getenv("EMPYREAN_STATE_DIR"); p && *p) return p;
    if (const char* p = ::getenv("RADIANCE_STATE_DIR"); p && *p) return p;
    if (const char* p = ::getenv("HOME"); p && *p) return std::string(p) + "/.cache/empyrean";
    return "/tmp/empyrean";
}

/* mkdir -p, 0700: create each missing prefix of dir in turn. Errors other than EEXIST are
 * reported, not swallowed — a state directory that cannot be created must surface here, in
 * context, rather than as a later write failure that reads like a disk problem. */
static void make_state_dirs(const std::string& dir) {
    if (dir.empty()) return;
    for (size_t i = 1; i <= dir.size(); i++) {
        if (i != dir.size() && dir[i] != '/') continue;
        const std::string prefix = dir.substr(0, i);
        if (::mkdir(prefix.c_str(), 0700) != 0 && errno != EEXIST) {
            RAD_WARN("keyring: cannot create state directory %s: %s", prefix.c_str(),
                     std::strerror(errno));
            return;
        }
    }
}

std::shared_ptr<Keyring> keyring_open(const std::string& api_key, std::string path) {
    if (path.empty()) path = keyring_default_dir() + "/keyring.json";
    /* The directory is the operator's state dir; make it 0700 when it does not exist. The
     * atomic writer handles the file's own 0600. */
    make_state_dirs(path.substr(0, path.find_last_of('/')));
    auto ring = std::make_shared<Keyring>(path);
    if (!api_key.empty()) {
        if (ring->import_bootstrap(api_key, KeyScope::operator_))
            RAD_INFO("keyring: configuration api-key imported as a revocable operator key "
                     "(manage with /admin/keys; the plaintext is never written anywhere)");
    }
    RAD_INFO("keyring: %zu key%s in %s", ring->size(), ring->size() == 1 ? "" : "s", path.c_str());
    return ring;
}

} // namespace server
} // namespace rad
