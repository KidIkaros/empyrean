/* rad_env.h -- the fork's dual-read environment shim (Empyrean rebrand stage 1).
 *
 * Every operational environment variable the engine reads is RADIANCE_<name> upstream.
 * The fork's public identity is Empyrean, so the operational surface reads EMPYREAN_<name>
 * first and falls back to RADIANCE_<name> — existing deployments (fleet.env, systemd units,
 * shell rc files) keep working unchanged, and upstream documentation/diff context stays
 * mechanically greppable. A variable set in BOTH forms resolves to the EMPYREAN_ one:
 * the new identity wins wherever the operator has bothered to set it.
 *
 * Semantics are identical to a direct getenv when no EMPYREAN_ variable is set (the
 * universal case during migration): presence is presence, including an empty value.
 *
 * rad_env("HOME")           reads EMPYREAN_HOME then RADIANCE_HOME
 * rad_env_names(environ..)  belongs to the caller — the diagnostic scan in core/engine.cpp
 *                           collects both prefixes itself.
 *
 * The header is freestanding (no other abi/ include) so every translation unit — core,
 * plugins, tools — can include it without pulling the ABI surface. C-linkage-safe: the
 * function is static inline, C99 and C++ both. */
#ifndef RAD_ENV_H
#define RAD_ENV_H

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#ifdef __cplusplus
extern "C" {
#endif
/* rad_env_full is for call sites that pass the variable's whole name around as a runtime
 * string (the per-arch calibration helpers take "RADIANCE_SPARK_CALIB_LAYERS" as a parameter,
 * diagnostics iterate a list). Given a name already carrying the RADIANCE_ prefix it dual-reads
 * the EMPYREAN_ form first; a name without the prefix is read as-is (XDG_CACHE_HOME and the
 * other non-prefixed operational variables are out of the rebrand's scope). */
static inline const char* rad_env_full(const char* name) {
    static const char rad_prefix[] = "RADIANCE_";
    char key[192];
    size_t plen = sizeof rad_prefix - 1;
    if (strncmp(name, rad_prefix, plen) == 0) {
        int n = snprintf(key, sizeof key, "EMPYREAN_%s", name + plen);
        if (n > 0 && n < (int)sizeof key) {
            const char* v = getenv(key);
            if (v) return v;
        }
    }
    return getenv(name);
}

static inline const char* rad_env(const char* suffix) {
    char key[192];
    /* suffixes in-tree are compile-time literals well under this; a longer one simply
     * falls through to the RADIANCE_ form rather than truncating into a wrong variable. */
    int n = snprintf(key, sizeof key, "EMPYREAN_%s", suffix);
    if (n > 0 && n < (int)sizeof key) {
        const char* v = getenv(key);
        if (v) return v;
    }
    n = snprintf(key, sizeof key, "RADIANCE_%s", suffix);
    if (n > 0 && n < (int)sizeof key)
        return getenv(key);
    return NULL;
}

#ifdef __cplusplus
}
#endif

#endif /* RAD_ENV_H */
