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

## Prefix-cache privacy posture (decided 2026-12-15, consulting qwen38)

Encryption-at-rest for the prefix cache was evaluated and REJECTED as security
theater for this threat model: every realistic key location (env var, 0600 key
file, keyring) is readable by the same-user malware that is the primary threat,
and home-dir backups sweep the key alongside the ciphertext. Real mitigations:

- persistence is OPT-IN in rad-autotune (`--persist-prefix-cache`) — the engine
  default (off) is no longer silently inverted by generated configs
- files stay 0600 in the state dir; serve script writes a CACHEDIR.TAG so
  backup tools exclude them
- disk-theft protection is LUKS/full-disk encryption — an OS concern, not ours

The 4 production fleet entries with prefix-cache-save predate this decision —
they were autotune's default, never an explicit user choice. To opt out: delete
the prefix-cache-save/prefix-cache-mib keys and reload.

## Memory management for load-use-unload operation (researched 2026-12-15)

The operator's pattern: no resident model — load when needed, graceful-unload
when done, game in between. Verified measurements on this box:

- cold load qwen38 from NVMe: 8.5 s quiet / up to 61 s under GPU contention
- cold load from USB bridge (266 MB/s measured): 45-60 s — disk-bound; radiance
  reads weights O_DIRECT so the page cache NEVER accelerates repeat loads.
  fast storage is the only fix, which is why qwen38's .rad now lives at
  ~/.local/share/radiance/hot/ (sha256-verified copy; usb original is backup)
- graceful unload: ~1 s, VRAM returns to ~1.9 GB desktop baseline. radunload
  in ~/.local/bin does it in one keystroke before gaming.
- pinned-memory pressure only exists during active inference in this pattern —
  the fleet-cumulative pinning and KFD-stall analyses apply to resident-model
  operation only. checkpoint-dir was evaluated and rejected as unneeded here.
- zswap+NVMe swapfile setup script at ~/memory-tuning-setup.sh (needs sudo) —
  the box had NO memory-pressure machinery: 1.9G swap 47% used, zswap off.
