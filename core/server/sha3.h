#pragma once

/* SHA3-256 (FIPS 202) — the keyring's at-rest hash, in the hash family the operator's
 * evidence-audited stack standardizes on (HKDF-SHA3-256, HMAC-SHA3-256, SHA3-256 key binding;
 * vallum corpus notes 14/23). The engine links no crypto library, so this is the compact
 * reference construction — Keccak-f[1600] over a byte stream, nothing else — pinned against
 * independently derived digests (openssl, python hashlib) in keyring_test. Chosen over SHA-256
 * for two reasons that are robustness, not primitive distrust: ecosystem consistency, and the
 * sponge construction carries no length-extension trap into any future reuse of this helper.
 *
 * Constant-time by construction: the permutation is input-independent in its operations —
 * no secret-dependent branches or memory indexing exist anywhere in it. One-shot only: the
 * keyring hashes short strings, streaming is unneeded. */

#include <cstdint>
#include <cstddef>
#include <string>

namespace rad {
namespace server {

std::string sha3_256_hex(const std::string& input);

/* Constant-time equality for digests and key material. Lengths here are never secret — hex
 * digests are fixed-size — but the discipline is uniform. */
bool sha3_ct_equal(const std::string& a, const std::string& b);

namespace detail {

/* The sponge, exposed for the test's multi-block pins. Rate 136 bytes (1088-bit rate,
 * 512-bit capacity) per FIPS 202 SHA3-256. */
struct Sha3Ctx {
    uint64_t lanes[25];
    uint8_t  block[136];
    size_t   used;
};

void sha3_init(Sha3Ctx& c);
void sha3_update(Sha3Ctx& c, const uint8_t* data, size_t len);
void sha3_final(Sha3Ctx& c, uint8_t out[32]);

} // namespace detail

} // namespace server
} // namespace rad
