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

## Prefix-cache persistence semantics (verified 2026-12-15 by kill -9 testing)

- Save is automatic on CLEAN engine stop only (SIGTERM / graceful unload); after an error or kill -9 nothing is written — deliberate, since device/cache state may be corrupt.
- Load consumes the file (deletes it) — the on-disk file exists ONLY while the engine is stopped. Never interpret a missing file as a bug while the server runs.
- Consequence: a crash loses the entire in-memory prefix cache. The mitigation path is `POST /admin/prefix-cache/save` (atomic tmp+fsync+rename write, safe while serving) — nothing invokes it periodically today.
- Writes are atomic (`.tmp`+fsync+rename), 0600, ownership/mode-validated before reading; loads verify checksums and fall back to cold start on any corruption.
- CRITICAL: `prefix-cache-save` without `prefix-cache-mib` saves nothing (no host tier) — the engine warns at runtime. Doctor checks this pairing in fleet.yaml.

## Serve script operational notes

- `start` regenerates /tmp/rx9060xt-radiance-active.yaml from fleet.yaml — edits to fleet.yaml never reach a running server until `reload` or restart. `reload` re-renders AND validates (refuses to push a broken config).
- Logs rotate one generation at start (`.1`) — the previous run's crash evidence survives the restart.
