/* tests/keyring_test.cpp — server/keyring.cpp and server/sha256.cpp.
 *
 * The keyring is the root of remote access: a regression here is not a wrong answer, it is a
 * door that should be closed standing open, or one that should be open standing closed. The
 * pins are behavioral: minted keys authenticate, revoked keys die and stay dead across reload,
 * rotation swaps atomically, the bootstrap tombstone survives revocation, a corrupt file is
 * never silently clobbered, and the plaintext of a key never appears in the file at rest.
 *
 * The SHA-256 pins are the published FIPS 180-4 vectors — the implementation is in-tree, so
 * the vectors are the only ground truth that matters.
 */
#include "rad_test.h"

#include "server/keyring.h"
#include "server/sha3.h"

#include <fstream>
#include <sys/stat.h>

using namespace rad::server;
using radtest::tmpdir;
using radtest::tmp_path;

namespace {

std::string read_all(const std::string& path) {
    std::ifstream f(path, std::ios::binary);
    return std::string((std::istreambuf_iterator<char>(f)), std::istreambuf_iterator<char>());
}

} // namespace

/* The vectors are the FIPS 202 digests as produced independently by openssl and python's
 * hashlib — two implementations, one answer, pinned here so the in-tree sponge can never drift. */
TEST(sha3_empty_matches_the_fips_vector) {
    CHECK_EQ(sha3_256_hex(""),
             std::string("a7ffc6f8bf1ed76651c14756a061d662f580ff4de43b49fa82d80a4b80f8434a"));
}

TEST(sha3_abc_matches_the_fips_vector) {
    CHECK_EQ(sha3_256_hex("abc"),
             std::string("3a985da74fe225b2045c172d6bd390bd855f086e3e9d525b46bfe24511431532"));
}

TEST(sha3_multibyte_message_matches_the_reference) {
    CHECK_EQ(sha3_256_hex("abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq"),
             std::string("41c0dba2a9d6240849100376a8235e2c82e1b9998a999e21db32dd97496d3376"));
}

TEST(sha3_million_a_matches_the_reference_multi_block) {
    /* ~7.4k sponge blocks: the absorb path's lane order and permutation rounds are exercised
     * here, not in the one-block vectors. */
    CHECK_EQ(sha3_256_hex(std::string(1000000, 'a')),
             std::string("5c8875ae474a3634ba4fd55ec85bffd661f32aca75c6d699d0cdcb6c115891c1"));
}

TEST(sha3_rate_boundary_messages_match_the_reference) {
    /* 135/136/137 bytes straddle the rate boundary — including the edge case where the domain
     * byte and the final pad bit share one byte. Reference digests from python hashlib. */
    CHECK_EQ(sha3_256_hex(std::string(135, 'x')),
             std::string("c150125edc74b56fb5cbfdd024fabe20ea5a99bd3c97305bbf7cb55885c106fe"));
    CHECK_EQ(sha3_256_hex(std::string(136, 'x')),
             std::string("5bc276bac9c582508b8fa9b3949e7ed9b6e584ee4d2925b29a426b9931ba1486"));
    CHECK_EQ(sha3_256_hex(std::string(137, 'x')),
             std::string("2f25a6351abe05e289a0a3e65fef42db7d5fc314936bdee4f6d54d04fb20a609"));
}


TEST(keyring_scope_names_roundtrip) {
    KeyScope s;
    CHECK(key_scope_parse("operator", s));
    CHECK(s == KeyScope::operator_);
    CHECK(key_scope_parse("service", s));
    CHECK(s == KeyScope::service);
    CHECK(!key_scope_parse("admin", s));
    CHECK(!key_scope_parse("", s));
    CHECK_EQ(std::string(key_scope_name(KeyScope::operator_)), std::string("operator"));
    CHECK_EQ(std::string(key_scope_name(KeyScope::service)), std::string("service"));
}

TEST(keyring_create_mints_a_rad_key_that_authenticates) {
    Keyring ring(tmp_path("ring-create.json"));
    std::string err;
    const auto made = ring.create("laptop", KeyScope::operator_, &err);
    CHECK(made.has_value());
    if (!made) return;
    CHECK_EQ(made->plaintext.size(), size_t(4 + 64));
    CHECK_EQ(made->plaintext.substr(0, 4), std::string("rad-"));
    for (const char c : made->plaintext.substr(4))
        CHECK((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f'));

    const auto info = ring.authenticate(made->plaintext);
    CHECK(info.has_value());
    if (info) {
        CHECK_EQ(info->name, std::string("laptop"));
        CHECK(info->scope == KeyScope::operator_);
        CHECK(info->last_used_unix > 0);
    }
    CHECK(err.empty());
}

TEST(keyring_rejects_unknown_and_empty_keys) {
    Keyring ring(tmp_path("ring-unknown.json"));
    std::string err;
    ring.create("laptop", KeyScope::operator_, &err);
    CHECK(!ring.authenticate("rad-0000000000000000000000000000000000000000000000000000000000000000"));
    CHECK(!ring.authenticate(""));
    CHECK(!ring.authenticate("wrong"));
}

TEST(keyring_plaintext_never_lands_in_the_file_at_rest) {
    const std::string path = tmp_path("ring-at-rest.json");
    Keyring ring(path);
    std::string err;
    const auto made = ring.create("laptop", KeyScope::operator_, &err);
    CHECK(made.has_value());
    if (!made) return;
    const std::string at_rest = read_all(path);
    CHECK(at_rest.find(made->plaintext) == std::string::npos);
    /* The stored verification material is the domain-separated digest... */
    CHECK(at_rest.find(sha3_256_hex("radiance-keyring/v1" + made->plaintext)) != std::string::npos);
    /* ...and the bare digest of the key is NOT what is stored: the separation is load-bearing,
     * a keyring digest must not be reproducible by, or confusable with, any other construction. */
    CHECK(at_rest.find(sha3_256_hex(made->plaintext)) == std::string::npos);
}

TEST(keyring_file_is_written_0600) {
    const std::string path = tmp_path("ring-perms.json");
    Keyring ring(path);
    std::string err;
    CHECK(ring.create("laptop", KeyScope::operator_, &err).has_value());
    struct stat st{};
    CHECK(::stat(path.c_str(), &st) == 0);
    CHECK_EQ(st.st_mode & 0777, 0600);
}

TEST(keyring_persistence_survives_a_reload) {
    const std::string path = tmp_path("ring-reload.json");
    std::string plaintext;
    {
        Keyring ring(path);
        std::string err;
        const auto made = ring.create("laptop", KeyScope::operator_, &err);
        CHECK(made.has_value());
        if (!made) return;
        plaintext = made->plaintext;
    }
    Keyring reopened(path);
    const auto info = reopened.authenticate(plaintext);
    CHECK(info.has_value());
    if (info) CHECK_EQ(info->name, std::string("laptop"));
}

TEST(keyring_revoked_key_dies_and_stays_dead_across_reload) {
    const std::string path = tmp_path("ring-revoke.json");
    std::string plaintext;
    {
        Keyring ring(path);
        std::string err;
        CHECK(ring.create("operator-main", KeyScope::operator_, &err).has_value());
        const auto made = ring.create("laptop", KeyScope::service, &err);
        CHECK(made.has_value());
        if (!made) return;
        plaintext = made->plaintext;
        CHECK(ring.revoke("laptop") == Keyring::RevokeOutcome::ok);
        CHECK(!ring.authenticate(plaintext).has_value());
        CHECK(ring.revoke("laptop") == Keyring::RevokeOutcome::absent); /* the second revocation names its class */
    }
    Keyring reopened(path);
    CHECK(!reopened.authenticate(plaintext).has_value());
}

TEST(keyring_revoking_the_last_key_is_refused_so_the_ring_never_empties_open) {
    const std::string path = tmp_path("ring-lastkey.json");
    Keyring ring(path);
    std::string err;
    const auto made = ring.create("only-key", KeyScope::operator_, &err);
    CHECK(made.has_value());
    if (!made) return;

    /* The invariant: keyed-ness is read off the ring's contents, so an emptied ring is an
     * OPEN deployment — revocation must never move in that direction. */
    CHECK(ring.revoke("only-key", &err) == Keyring::RevokeOutcome::invariant_refused);
    CHECK(has(err, "last credential"));
    /* ...and the key still answers: nothing about the refusal was half-applied. */
    CHECK(ring.authenticate(made->plaintext).has_value());

    /* The supported flow: create the replacement first, then the revocation is legal. */
    CHECK(ring.create("successor", KeyScope::operator_, &err).has_value());
    CHECK(ring.revoke("only-key") == Keyring::RevokeOutcome::ok);
    CHECK(!ring.authenticate(made->plaintext).has_value());
    CHECK_EQ(ring.size(), size_t(1));
}

TEST(keyring_rotate_swaps_atomically_and_preserves_scope) {
    const std::string path = tmp_path("ring-rotate.json");
    Keyring ring(path);
    std::string err;
    const auto made = ring.create("laptop", KeyScope::operator_, &err);
    CHECK(made.has_value());
    if (!made) return;
    const auto rotated = ring.rotate("laptop", &err);
    CHECK(rotated.has_value());
    if (!rotated) return;
    CHECK(rotated->plaintext != made->plaintext);
    CHECK(!ring.authenticate(made->plaintext).has_value());
    const auto info = ring.authenticate(rotated->plaintext);
    CHECK(info.has_value());
    if (info) {
        CHECK_EQ(info->name, std::string("laptop"));
        CHECK(info->scope == KeyScope::operator_);
    }
    /* ...and the swap reached the disk, so a reload sees exactly the new key. */
    Keyring reopened(path);
    CHECK(!reopened.authenticate(made->plaintext).has_value());
    CHECK(reopened.authenticate(rotated->plaintext).has_value());

    CHECK(!ring.rotate("no-such-key", &err).has_value());
    CHECK(!err.empty());
}

TEST(keyring_duplicate_and_invalid_names_are_rejected) {
    Keyring ring(tmp_path("ring-names.json"));
    std::string err;
    CHECK(ring.create("laptop", KeyScope::operator_, &err).has_value());
    CHECK(!ring.create("laptop", KeyScope::service, &err).has_value());
    CHECK(!err.empty());
    for (const char* bad : {"", "has space", "has/slash", "has\ttab", "semi;colon",
                            "ünicode"}) {
        err.clear();
        CHECK(!ring.create(bad, KeyScope::service, &err).has_value());
        CHECK(!err.empty());
    }
    err.clear();
    CHECK(ring.create(std::string(64, 'a'), KeyScope::service, &err).has_value());
    CHECK(!ring.create(std::string(65, 'a'), KeyScope::service, &err).has_value());
}

TEST(keyring_first_key_is_operator_and_the_last_operator_never_leaves) {
    const std::string path = tmp_path("ring-opinvariant.json");
    Keyring ring(path);
    std::string err;

    /* A service-first ring is a remote lockout minted by the API meant to prevent one:
     * refused, with the remedy in the message. */
    CHECK(!ring.create("ci-runner", KeyScope::service, &err).has_value());
    CHECK(has(err, "first credential must be operator"));
    CHECK_EQ(ring.size(), size_t(0));

    /* Operator first, then service keys are welcome. */
    CHECK(ring.create("operator-main", KeyScope::operator_, &err).has_value());
    CHECK(ring.create("ci-runner", KeyScope::service, &err).has_value());

    /* The last operator key never leaves — even while other keys remain, since service
     * scope cannot administer. The flow is create-then-revoke. */
    err.clear();
    CHECK(ring.revoke("operator-main", &err) == Keyring::RevokeOutcome::invariant_refused);
    CHECK(has(err, "last operator credential"));
    CHECK(ring.create("operator-two", KeyScope::operator_, &err).has_value());
    CHECK(ring.revoke("operator-main", &err) == Keyring::RevokeOutcome::ok);
    /* Service keys face no such rule: scope membership is theirs to end. */
    CHECK(ring.revoke("ci-runner", &err) == Keyring::RevokeOutcome::ok);
}

TEST(keyring_bootstrap_imports_once_and_the_tombstone_survives_revocation) {
    const std::string path = tmp_path("ring-bootstrap.json");
    const std::string config_key = "legacy-static-key-from-fleet-env";
    {
        Keyring ring(path);
        CHECK(ring.import_bootstrap(config_key, KeyScope::operator_));
        CHECK(ring.bootstrap_imported());
        /* The config key now authenticates as an ordinary key. */
        const auto info = ring.authenticate(config_key);
        CHECK(info.has_value());
        if (info) CHECK_EQ(info->name, std::string("bootstrap"));
        /* Importing again is a no-op. */
        CHECK(!ring.import_bootstrap(config_key, KeyScope::operator_));
    }
    {
        Keyring reopened(path);
        CHECK(reopened.bootstrap_imported());
        /* The operator deliberately retires the bootstrap key — create-then-revoke, since
         * the ring never empties through revocation... */
        std::string err;
        CHECK(reopened.create("operator-main", KeyScope::operator_, &err).has_value());
        CHECK(reopened.revoke("bootstrap") == Keyring::RevokeOutcome::ok);
        CHECK(!reopened.authenticate(config_key).has_value());
    }
    {
        /* ...and a restart must not resurrect it: the tombstone is in the file. */
        Keyring twice(path);
        CHECK(twice.bootstrap_imported());
        CHECK(!twice.import_bootstrap(config_key, KeyScope::operator_));
        CHECK(!twice.authenticate(config_key).has_value());
    }
}

TEST(keyring_bootstrap_import_when_the_key_is_already_present_marks_without_duplicating) {
    const std::string path = tmp_path("ring-bootstrap-dup.json");
    Keyring ring(path);
    std::string err;
    const auto made = ring.create("laptop", KeyScope::operator_, &err);
    CHECK(made.has_value());
    if (!made) return;
    CHECK(!ring.import_bootstrap(made->plaintext, KeyScope::operator_));
    CHECK(ring.bootstrap_imported());
    CHECK_EQ(ring.size(), size_t(1)); /* one key, one label — not two names for one digest */
}

TEST(keyring_corrupt_file_loads_empty_and_moves_aside_on_mutation) {
    const std::string path = tmp_path("ring-corrupt.json");
    {
        std::ofstream f(path);
        f << "this is not json {{{\n";
    }
    {
        Keyring ring(path);
        CHECK(ring.loaded_corrupt());
        CHECK_EQ(ring.size(), size_t(0));
        std::string err;
        CHECK(ring.create("recovery", KeyScope::operator_, &err).has_value());
    }
    /* The corrupt original was moved aside, not clobbered. */
    bool aside_found = false;
    for (const auto& entry : std::filesystem::directory_iterator(tmpdir()))
        if (entry.path().filename().string().find("ring-corrupt.json.corrupt-") == 0)
            aside_found = true;
    CHECK(aside_found);
    /* ...and the fresh ring is a valid file that reloads. */
    Keyring reopened(path);
    CHECK(!reopened.loaded_corrupt());
    CHECK_EQ(reopened.size(), size_t(1));
}

TEST(keyring_missing_file_is_an_empty_ring_not_a_corrupt_one) {
    Keyring ring(tmp_path("ring-never-existed.json"));
    CHECK(!ring.loaded_corrupt());
    CHECK_EQ(ring.size(), size_t(0));
}

TEST(keyring_list_reports_metadata_without_key_material) {
    Keyring ring(tmp_path("ring-list.json"));
    std::string err;
    ring.create("laptop", KeyScope::operator_, &err);
    ring.create("hermes-prod", KeyScope::service, &err);
    const auto keys = ring.list();
    CHECK_EQ(keys.size(), size_t(2));
    bool saw_laptop = false, saw_hermes = false;
    for (const KeyInfo& k : keys) {
        if (k.name == "laptop") { saw_laptop = true; CHECK(k.scope == KeyScope::operator_); }
        if (k.name == "hermes-prod") { saw_hermes = true; CHECK(k.scope == KeyScope::service); }
        CHECK(k.created_unix > 0);
    }
    CHECK(saw_laptop);
    CHECK(saw_hermes);
    CHECK(ring.has("laptop"));
    CHECK(!ring.has("phone"));
}

RAD_TEST_MAIN()

/* --------------------------------------------------------------- pins (ADR-0076) */

/* A syntactically valid pin for tests: 64 lowercase hex characters. Not a real peer's
 * fingerprint — shape is all the ring validates. */
static const std::string kPinA =
    "a1b2c3d4a1b2c3d4a1b2c3d4a1b2c3d4a1b2c3d4a1b2c3d4a1b2c3d4a1b2c3d4";
static const std::string kPinB =
    "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";


/* Every box establishes operator authority before service credentials exist — the ring's
 * first-credential rule demands it, and these tests honor the same shape. */
static void establish_operator(Keyring& ring) {
    std::string err;
    ring.create("test-operator", KeyScope::operator_, &err);
}

TEST(pin_registration_stores_plaintext_public_material_and_resolves_scope) {
    Keyring ring(tmp_path("ring-pin-basic.json"));
    establish_operator(ring);
    std::string err;
    CHECK(ring.register_pin("skygyard", kPinA, KeyScope::service, &err));
    CHECK(err.empty());

    const auto info = ring.pin_scope(kPinA);
    CHECK(info.has_value());
    if (info) {
        CHECK_EQ(info->name, std::string("skygyard"));
        CHECK(info->scope == KeyScope::service);
        CHECK_EQ(info->pin, kPinA);
        CHECK(info->created_unix > 0);
        CHECK(info->last_used_unix > 0);
    }
    /* The pin is public: the file carries it verbatim, no hashing, no secrecy theater. */
    CHECK(read_all(tmp_path("ring-pin-basic.json")).find(kPinA) != std::string::npos);
}

TEST(pin_shape_validation_rejects_typos_at_registration) {
    Keyring ring(tmp_path("ring-pin-shape.json"));
    std::string err;
    CHECK(!ring.register_pin("short", "abcd", KeyScope::service, &err));
    CHECK(err.find("64-character") != std::string::npos);
    err.clear();
    CHECK(!ring.register_pin("upper", "A1B2C3D4E5F60718293A4B5C6D7E8F90123456789ABCDEF0123456789ABCDEF012",
                             KeyScope::service, &err));
    CHECK(!err.empty());
    err.clear();
    CHECK(!ring.register_pin("nothex", "g1b2c3d4e5f60718293a4b5c6d7e8f90123456789abcdef0123456789abcdef012",
                             KeyScope::service, &err));
    CHECK(!err.empty());
    CHECK(!ring.pin_scope("abcd").has_value());
}

TEST(one_identity_one_entry_and_one_name_one_credential) {
    Keyring ring(tmp_path("ring-pin-dedupe.json"));
    establish_operator(ring);
    std::string err;
    CHECK(ring.register_pin("skygyard", kPinA, KeyScope::service, &err));
    CHECK(!ring.register_pin("skygyard-again", kPinA, KeyScope::service, &err));
    CHECK(err.find("already registered") != std::string::npos);
    err.clear();
    CHECK(!ring.register_pin("skygyard", kPinB, KeyScope::service, &err));
    /* names are one namespace across keys and pins: a key may not wear a pin's name */
    const auto made = ring.create("laptop", KeyScope::operator_, &err);
    CHECK(made.has_value());
    err.clear();
    CHECK(!ring.register_pin("laptop", kPinB, KeyScope::service, &err));
    CHECK(err.find("already in the ring") != std::string::npos);
    err.clear();
    CHECK(!ring.create("skygyard", KeyScope::service, &err).has_value());
}

TEST(pin_revocation_dies_and_stays_dead_across_reload) {
    const std::string path = tmp_path("ring-pin-revoke.json");
    {
        Keyring ring(path);
        std::string err;
        CHECK(ring.create("operator-main", KeyScope::operator_, &err).has_value());
        CHECK(ring.register_pin("skygyard", kPinA, KeyScope::service, &err));
        CHECK(ring.revoke_pin("skygyard") == Keyring::RevokeOutcome::ok);
        CHECK(!ring.pin_scope(kPinA).has_value());
        CHECK(ring.revoke_pin("skygyard") == Keyring::RevokeOutcome::absent);
    }
    {
        Keyring ring(path);
        CHECK(!ring.pin_scope(kPinA).has_value());
    }
}

TEST(the_invariant_population_is_keys_and_pins_as_one) {
    /* ADR-0076 §6: the ring never empties of operator authority through revocation, whether
     * that authority is bearer or pin — so a lone operator pin protects itself exactly as a
     * lone operator key does, and either kind satisfies the other's never-empty. */
    Keyring ring(tmp_path("ring-pin-invariants.json"));
    std::string err;
    CHECK(ring.register_pin("mesh-operator", kPinA, KeyScope::operator_, &err));
    CHECK(ring.revoke_pin("mesh-operator", &err) == Keyring::RevokeOutcome::invariant_refused);
    CHECK(err.find("last credential") != std::string::npos);

    /* adding a service key does not free the operator pin: population counts authority */
    CHECK(ring.create("svc", KeyScope::service, &err).has_value());
    CHECK(ring.revoke_pin("mesh-operator", &err) == Keyring::RevokeOutcome::invariant_refused);
    CHECK(err.find("last operator") != std::string::npos);

    /* an operator KEY does: the pin can go once replacement authority exists */
    CHECK(ring.create("operator-main", KeyScope::operator_, &err).has_value());
    CHECK(ring.revoke_pin("mesh-operator", &err) == Keyring::RevokeOutcome::ok);

    /* and symmetrically: a lone operator key is protected even though service pins exist */
    CHECK(ring.register_pin("mesh-svc", kPinB, KeyScope::service, &err));
    CHECK(ring.revoke("operator-main", &err) == Keyring::RevokeOutcome::invariant_refused);
}

TEST(ring_size_counts_keys_and_pins_together) {
    Keyring ring(tmp_path("ring-pin-size.json"));
    std::string err;
    CHECK_EQ(ring.size(), size_t(0));
    establish_operator(ring);
    CHECK(ring.register_pin("p", kPinA, KeyScope::service, &err));
    CHECK_EQ(ring.size(), size_t(2));
    CHECK(ring.create("k", KeyScope::operator_, &err).has_value());
    CHECK_EQ(ring.size(), size_t(3));
}

TEST(pins_survive_a_reload_in_birth_order) {
    const std::string path = tmp_path("ring-pin-reload.json");
    {
        Keyring ring(path);
        std::string err;
        establish_operator(ring);
        CHECK(ring.register_pin("first", kPinA, KeyScope::service, &err));
        CHECK(ring.register_pin("second", kPinB, KeyScope::operator_, &err));
    }
    {
        Keyring ring(path);
        const auto pins = ring.list_pins();
        CHECK_EQ(pins.size(), size_t(2));
        if (pins.size() == 2) {
            CHECK_EQ(pins[0].name, std::string("first"));
            CHECK_EQ(pins[1].name, std::string("second"));
            CHECK(pins[1].scope == KeyScope::operator_);
        }
    }
}
