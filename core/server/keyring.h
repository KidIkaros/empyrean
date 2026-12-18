#pragma once

/* server/keyring.h — the multi-key credential store that replaces the single static api-key.
 *
 * Posture (operator-adjudicated design, qwen38 consultation):
 *
 *   - Keys are server-generated opaque tokens: "rad-" + 64 lowercase hex chars, 256 bits of
 *     getrandom() entropy. Users never invent keys — invented keys are weak keys.
 *   - At rest the ring holds domain-separated SHA3-256 hex digests only. The plaintext exists exactly once, in
 *     the create/rotate response. Losing the file means losing the ability to verify keys,
 *     never the ability to reconstruct them.
 *   - Names are operator-chosen labels: they identify the key's holder or purpose ("laptop",
 *     "hermes-prod") and are how admin operations address a key. Unique, [A-Za-z0-9._-]{1,64}.
 *   - Scopes: operator keys answer every route; service keys answer inference routes only.
 *     The scope model exists so a leaked integration credential is not a fleet-administration
 *     credential.
 *   - The legacy configuration api-key is imported once as an ordinary revocable key named
 *     "bootstrap" — the import tombstone survives revocation, so a deliberately revoked
 *     bootstrap key never resurrects at the next boot.
 *   - Persistence is one JSON file, 0600, tmp+fsync+rename atomic. A corrupt file loads as
 *     an empty ring with a loud log and is moved aside (never silently clobbered) on the
 *     first successful mutation — the loopback operator path is socket-level and does not
 *     depend on this file, so local recovery is always possible.
 *
 * last_used is tracked in memory accurately and persisted best-effort at the next mutation:
 * writing the file on every authenticated request would be a wear-and-latency tax on the hot
 * path for an audit nicety.
 */

#include <memory>
#include <mutex>
#include <optional>
#include <string>
#include <unordered_map>
#include <vector>

namespace rad {
namespace server {

enum class KeyScope { service, operator_ };

const char* key_scope_name(KeyScope s);
bool key_scope_parse(const std::string& text, KeyScope& out);

struct KeyInfo {
    std::string name;
    KeyScope scope = KeyScope::service;
    int64_t created_unix = 0;
    int64_t last_used_unix = 0;
};

struct CreatedKey {
    KeyInfo info;
    std::string plaintext; /* the one time the key exists in recoverable form */
};

/* A pin entry: a vallum peer identity registered for application scope (ADR-0076). Pins are
 * PUBLIC key material — the handshake, never secrecy, is the proof — so they are stored in
 * plaintext, listed in full, copied freely, and carry none of the bearer keys' at-rest
 * machinery. `pin` is the 64-hex SHA3-256 fingerprint of the peer's canonical pin string. */
struct PinInfo {
    std::string name;
    std::string pin;
    KeyScope   scope = KeyScope::service;
    int64_t    created_unix = 0;
    int64_t    last_used_unix = 0;
};

class Keyring {
  public:
    explicit Keyring(std::string path);

    const std::string& path() const { return path_; }

    /* The presented plaintext key's info when the ring holds its digest. Updates last_used
     * in memory. Constant-work per lookup: the digest is the index, so no per-record compare
     * of attacker-influenced material exists to time. */
    std::optional<KeyInfo> authenticate(const std::string& presented);

    /* Generate a fresh key under `name`. nullopt and `err` set when the name is invalid or
     * taken. The plaintext is in the result exactly once — it is never written anywhere. */
    std::optional<CreatedKey> create(const std::string& name, KeyScope scope, std::string* err);

    /* Remove the named key. The outcome is exact, never inferred from whether err is set:
     * absent — no such key; invariant_refused — it is the ring's LAST key or last OPERATOR key
     * (keyed-ness is read off the ring's contents, so emptying it would fail the deployment
     * OPEN, and a ring without an operator is a deployment no one can administer — the flow
     * for replacing either is create-then-revoke; retiring the ring itself is deleting the
     * file on the box, a deliberately physical act); io_error — the write to disk failed and
     * memory was rolled back to agree with the file. `err` carries the operator-readable
     * reason for every non-ok outcome. */
    enum class RevokeOutcome { ok, absent, invariant_refused, io_error };
    RevokeOutcome revoke(const std::string& name, std::string* err = nullptr);

    /* Replace the named key with a freshly generated one in a single atomic write: the old
     * key dies in the same write that births the new, so no window exists where neither or
     * both are valid. Scope is preserved. nullopt when the name is absent. */
    std::optional<CreatedKey> rotate(const std::string& name, std::string* err);

    /* The pin operations mirror the key surface minus rotation: a peer rotating its identity
     * keys produces a NEW pin, and continuity across that rotation is a re-registration
     * decision, never an inference (ADR-0076). Registration validates the fingerprint's shape.
     * pin_scope is the attestation hot path: fingerprint in, scope out, last_used touched. */
    std::optional<PinInfo> pin_scope(const std::string& pin_fingerprint);
    bool register_pin(const std::string& name, const std::string& pin, KeyScope scope, std::string* err);
    RevokeOutcome revoke_pin(const std::string& name, std::string* err = nullptr);
    std::vector<PinInfo> list_pins() const;

    std::vector<KeyInfo> list() const;
    bool has(const std::string& name) const;
    /* Both credential kinds count: a ring holding only pins is still a keyed deployment. */
    size_t size() const;

    /* One-time import of the configuration key, tombstoned PER DIGEST: a digest once imported
     * is never imported again, so a deliberately revoked bootstrap key never resurrects at the
     * next boot — while a genuinely rotated configuration key (a digest the ring has never
     * seen) still imports, because that is what the operator means by rotating it. True when
     * it imported. Collision with a live "bootstrap" name picks "bootstrap-2", "-3", ... —
     * the point is the key, not the label. */
    bool import_bootstrap(const std::string& plaintext_key, KeyScope scope);

    /* True when any bootstrap import has ever happened — informational, not a gate. */
    bool bootstrap_imported() const;

    /* True when the file existed but failed to parse — the ring is running empty and the
     * first mutation will move the corrupt file aside rather than overwrite it. */
    bool loaded_corrupt() const;

  private:
    struct Record {
        KeyInfo info;
        std::string digest_hex;
    };
    struct PinRecord {
        PinInfo info;
    };

    std::string path_;
    mutable std::mutex mu_;
    std::unordered_map<std::string, Record> by_digest_;
    std::unordered_map<std::string, PinRecord> by_pin_;   /* keyed by the fingerprint itself — public material */
    size_t operator_count_locked() const;                 /* keys + pins as one population (ADR-0076 §6) */
    std::unordered_map<std::string, bool> bootstrap_tombstones_;
    bool bootstrap_imported_ = false;
    bool loaded_corrupt_ = false;

    const Record* find_by_name_locked(const std::string& name) const;
    Record* find_by_name_locked(const std::string& name);
    const PinRecord* find_pin_by_name_locked(const std::string& name) const;
    void load_locked();
    bool persist_locked();            /* false on io error — caller reports */
    static std::string generate_plaintext();
    static bool name_valid(const std::string& name);
    std::optional<CreatedKey> create_locked(const std::string& name, KeyScope scope,
                                            std::string* err);
};

/* Default keyring path resolution: explicit config wins; else $EMPYREAN_STATE_DIR or
 * $RADIANCE_STATE_DIR when set; else ~/.cache/empyrean. The filename is always keyring.json. */
std::string keyring_default_dir();

/* Open the process keyring at the resolved path, creating the directory (0700) when absent,
 * and import the configuration api-key as the bootstrap credential when one is configured.
 * This is the one construction path both serving modes (fleet, single-model) use, so the
 * semantics of "the static key becomes a revocable ring entry" hold identically everywhere.
 * Never null; path resolution always falls back to something writable-or-loud. */
std::shared_ptr<Keyring> keyring_open(const std::string& api_key, std::string path = "");

} // namespace server
} // namespace rad
