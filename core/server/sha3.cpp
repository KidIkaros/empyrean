#include "sha3.h"

#include <cstring>

namespace rad {
namespace server {

/* Keccak-f[1600]: 24 rounds over 25 lanes. The rotation offsets and round constants are the
 * FIPS 202 constants; the lane index convention is x + 5y with little-endian byte order, as
 * in the specification. Correctness is established end-to-end by the digest vectors in the
 * tests rather than by inspection of the tables. */

static const uint64_t RC[24] = {
    0x0000000000000001ULL, 0x0000000000008082ULL, 0x800000000000808aULL, 0x8000000080008000ULL,
    0x000000000000808bULL, 0x0000000080000001ULL, 0x8000000080008081ULL, 0x8000000000008009ULL,
    0x000000000000008aULL, 0x0000000000000088ULL, 0x0000000080008009ULL, 0x000000008000000aULL,
    0x000000008000808bULL, 0x800000000000008bULL, 0x8000000000008089ULL, 0x8000000000008003ULL,
    0x8000000000008002ULL, 0x8000000000000080ULL, 0x000000000000800aULL, 0x800000008000000aULL,
    0x8000000080008081ULL, 0x8000000000008080ULL, 0x0000000080000001ULL, 0x8000000080008008ULL,
};

/* r[x][y], indexed [x + 5y]: row y of the table is the five x-lanes of that y. (The
 * specification prints the offsets with x running down — transcribed wrong once here and
 * caught by the test vectors, which is what the vectors are for.) */
static const int RHO[25] = {
     0,  1, 62, 28, 27,
    36, 44,  6, 55, 20,
     3, 10, 43, 25, 39,
    41, 45, 15, 21,  8,
    18,  2, 61, 56, 14,
};

static inline uint64_t rotl64(uint64_t x, int n) {
    return n == 0 ? x : (x << n) | (x >> (64 - n));
}

static void keccak_f1600(uint64_t a[25]) {
    for (int round = 0; round < 24; round++) {
        /* theta */
        uint64_t c[5], d[5];
        for (int x = 0; x < 5; x++)
            c[x] = a[x] ^ a[x + 5] ^ a[x + 10] ^ a[x + 15] ^ a[x + 20];
        for (int x = 0; x < 5; x++)
            d[x] = c[(x + 4) % 5] ^ rotl64(c[(x + 1) % 5], 1);
        for (int x = 0; x < 5; x++)
            for (int y = 0; y < 5; y++) a[x + 5 * y] ^= d[x];

        /* rho + pi */
        uint64_t b[25];
        for (int x = 0; x < 5; x++)
            for (int y = 0; y < 5; y++)
                b[y + 5 * ((2 * x + 3 * y) % 5)] = rotl64(a[x + 5 * y], RHO[x + 5 * y]);

        /* chi */
        for (int y = 0; y < 5; y++)
            for (int x = 0; x < 5; x++)
                a[x + 5 * y] = b[x + 5 * y] ^ (~b[(x + 1) % 5 + 5 * y] & b[(x + 2) % 5 + 5 * y]);

        /* iota */
        a[0] ^= RC[round];
    }
}

namespace detail {

void sha3_init(Sha3Ctx& c) {
    memset(c.lanes, 0, sizeof c.lanes);
    c.used = 0;
}

static void absorb_block(Sha3Ctx& c, const uint8_t* p) {
    /* The rate is 136 bytes = 17 lanes; lanes past the rate are never touched. */
    for (int i = 0; i < 17; i++) {
        uint64_t lane = 0;
        for (int j = 0; j < 8; j++) lane |= (uint64_t)p[i * 8 + j] << (8 * j);
        c.lanes[i] ^= lane;
    }
    keccak_f1600(c.lanes);
}

void sha3_update(Sha3Ctx& c, const uint8_t* data, size_t len) {
    while (len > 0) {
        const size_t take = 136 - c.used < len ? 136 - c.used : len;
        memcpy(c.block + c.used, data, take);
        c.used += take;
        data += take;
        len -= take;
        if (c.used == 136) {
            absorb_block(c, c.block);
            c.used = 0;
        }
    }
}

void sha3_final(Sha3Ctx& c, uint8_t out[32]) {
    /* pad10*1 with the FIPS 202 SHA-3 domain byte 0x06 (not raw Keccak's 0x01). */
    memset(c.block + c.used, 0, 136 - c.used);
    c.block[c.used] = 0x06;
    c.block[135] |= 0x80;
    absorb_block(c, c.block);
    for (int i = 0; i < 4; i++)
        for (int j = 0; j < 8; j++) out[i * 8 + j] = (uint8_t)(c.lanes[i] >> (8 * j));
}

} // namespace detail

std::string sha3_256_hex(const std::string& input) {
    detail::Sha3Ctx c;
    detail::sha3_init(c);
    detail::sha3_update(c, (const uint8_t*)input.data(), input.size());
    uint8_t out[32];
    detail::sha3_final(c, out);
    static const char* hexd = "0123456789abcdef";
    std::string r;
    r.reserve(64);
    for (int i = 0; i < 32; i++) {
        r += hexd[out[i] >> 4];
        r += hexd[out[i] & 15];
    }
    return r;
}

bool sha3_ct_equal(const std::string& a, const std::string& b) {
    if (a.size() != b.size()) return false;
    uint8_t diff = 0;
    for (size_t i = 0; i < a.size(); i++) diff |= (uint8_t)a[i] ^ (uint8_t)b[i];
    return diff == 0;
}

} // namespace server
} // namespace rad
