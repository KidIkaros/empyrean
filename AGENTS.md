# radiance — agent working notes

## Verify

- Engine test suite: `cd build && ctest` (177/177 as of the phase-2 work) — or the project's
  documented test runner if one exists; check before assuming.
- `rad-autotune` behavior is NOT covered by the engine suite — test it manually against a
  scratch copy of fleet.yaml (`--apply` writes in place!). Merge mode is the default;
  `--force` restores full replacement.
- Validate config changes with the real engine: `radiance --check --config <yaml>` plus a
  live fleet start when memory behavior changes. The server's own startup log prints the
  real memory budget table — calibrate estimators against it, never against assumptions.

## Hardware truths (RX 9060 XT, measured — do not re-derive)

- The "16 GiB" card exposes 15.92 GiB; system overhead (desktop/driver) is ~2048 MiB.
- Activation arena scales with total tokens: ~7.3 MiB per K-token (952 MiB at 128K).
- KV demand is worst-case `ctx × max-num-seqs` full sessions — the server provisions exactly
  that (135104 tokens for 2×64K).
- `prefix-cache-save` without `prefix-cache-mib` saves nothing (server warns).
