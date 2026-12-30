# radiance — agent working notes

## Verify

- Engine test suite: `ctest --preset fast` for the inner loop, `ctest --preset host` for
  CPU/host coverage. Do NOT run bare `ctest`/`ctest --preset full` on this box while it is
  in use: the full tier includes GPU-torture tests, and gfx1200 queue-lifecycle resets are
  a known session killer here.
- The fast preset runs 8-way parallel and a few timing/IO-sensitive suites (transport,
  device, runtime, util observed 2026-12-19) can fail only under production memory/IO
  pressure. Rerun the named failures serially (`ctest --preset fast -j1 -R ...`) before
  calling them regressions; a serial pass plus a parallel pass everywhere else is full
  coverage on this box.
- `rad-autotune` behavior is NOT covered by the engine suite — test it manually against a
  scratch copy of fleet.yaml (`--apply` writes in place!). Merge mode is the default;
  `--force` restores full replacement.
- Dashboard dependency updates: use npm's release-age gate (`npm install --min-release-age 7`)
  so security updates do not pull hours-old transitive tarballs. Afterward verify `npm audit`,
  `npm run lint`, and `npm run embed` in `dashboard/`; `embed` rewrites the committed header but
  does NOT re-record its outer hash. If the header bytes change, run
  `tests/artifact_sums.sh "$PWD" --record core/server/dashboard_page.h` from the repo root, then
  `ctest -R '^(dashboard_page|artifact_sums|dashboard_test)$'` in `build/`.
- Validate config changes with the real engine: `radiance --check --config <yaml>` plus a
  live fleet start when memory behavior changes. The server's own startup log prints the
  real memory budget table — calibrate estimators against it, never against assumptions.

## The keyring — api credentials are scoped, revocable, server-generated (added 2026-12-18)

> CURRENT POSTURE (2026-12-19): KEYS RETIRED — production is fully keyless. See "KEYS RETIRED"
> below. This section and "Keyring production posture" describe the dormant machinery; do not
> reactivate it in production without an operator directive.

- `rad-<64hex>` keys with operator/service scopes live in `<state>/keyring.json` (0600);
  at rest only domain-separated SHA3-256 digests (`"radiance-keyring/v1" ‖ key`). The
  static config api-key bootstraps in ONCE as a revocable operator key named `bootstrap`,
  tombstoned per digest — once a ring is wired, the static key is never a live check.
- Two invariants enforced in core/server/keyring.cpp — do not weaken them: the ring never
  empties through revocation (empty ring = OPEN deployment, fail-open), and the first key
  is always operator scope (service-first = remote lockout). Both refuse with create-first-
  then-revoke remedies. Retiring the ring deliberately = deleting the file on the box.
- Scope consumption: guards read `req.auth_scope`, NEVER `authenticated` (a service key sets
  that too). `Server::operator_admitted` / fleet `operator_ok` are the two predicates; the
  loopback-keyless admit and in-process dispatch (raw_peer empty — no socket can produce it)
  count as operator scope. Admin/state-changing routes are operator-only; inference routes
  answer any authenticated key.
- TEST ISOLATION IS LOAD-BEARING: the ring is a per-box singleton in production, so every
  test fixture sets `ServerOptions::keyring_path` / `FleetConfig::keyring_path` to
  `radtest::unique_keyring_path()`. Without it one case's bootstrap key silently keys the
  next case's intentionally keyless server — the 38-failure transport regression of
  2026-12-18 was exactly this. The harness also redirects EMPYREAN_STATE_DIR per process.
- The end-to-end pin is fleet_guard_test.cpp's
  fleet_admin_keys_mint_list_rotate_revoke_and_never_empty_over_a_socket — run it after any
  auth-seam change: `./tests/rad_suite_core --suite fleet_guard_test` in build/.

## Hardware truths (RX 9060 XT, measured — do not re-derive)

- The "16 GiB" card exposes 15.92 GiB; system overhead (desktop/driver) is ~2048 MiB.
- Activation arena scales with total tokens: ~7.3 MiB per K-token (952 MiB at 128K).
- KV demand is worst-case `ctx × max-num-seqs` full sessions — the server provisions exactly
  that (135104 tokens for 2×64K).
- `prefix-cache-save` without `prefix-cache-mib` saves nothing (server warns).
- IOMMU: the CPU is Intel i5-14400F — `amd_iommu=off` on the old cmdline was a dead no-op,
  so DMA translation stayed active (DMA-FQ groups; measured 10-21% prefill cost on
  host-pooled MoEs). Fixed 2026-12-24 in /etc/default/grub: `intel_iommu=off` replaces it
  (backup /etc/default/grub.bak-20261224). VERIFIED post-reboot same day: zero iommu_groups,
  engine reports `iommu off`, FINDINGS clean (0 warnings), vision-probe eff 81 tok/s,
  cold load 92s (was 155s). If VFIO/VM passthrough is ever needed, switch to `iommu=pt`.

## Prefix-cache persistence semantics (verified 2026-12-15 by kill -9 testing)

- Save is automatic on CLEAN engine stop only (SIGTERM / graceful unload); after an error or kill -9 nothing is written — deliberate, since device/cache state may be corrupt.
- Load consumes the file (deletes it) — the on-disk file exists ONLY while the engine is stopped (or since the last online insurance save). Never interpret a missing file as a bug while the server runs.
- Consequence: a crash loses the in-memory prefix cache unless a recent online save exists. The mitigation path is `POST /admin/prefix-cache/save` (atomic tmp+fsync+rename write, safe while serving). Production invokes it through `scripts/rx9060xt-prefix-cache-save` + `deploy/rx9060xt/systemd/empyrean-prefix-cache-save.timer`: generation-first save, then activity-sensitive saves at most every 30min per model, skipping busy or cold models.
- Writes are atomic (`.tmp`+fsync+rename), 0600, ownership/mode-validated before reading; loads verify checksums and fall back to cold start on any corruption. If shutdown dies after the write but before the rename, a complete `.tmp` is a recovery candidate and the checksum decides; a partial one is never trusted.
- CRITICAL: `prefix-cache-save` without `prefix-cache-mib` saves nothing (no host tier) — the engine warns at runtime. Doctor checks this pairing in fleet.yaml.

## KEYS RETIRED — operator directive 2026-12-19, do not re-key, do not re-litigate

The operator's words: "drop the keys, you have no business making locks for this anymore."
The production fleet now runs fully keyless: the static key is commented out of
~/.config/empyrean/fleet.env and the keyring file is retired to
~/.cache/empyrean/keyring.json.retired-20261219 (renamed, not deleted — the material
is inert history, the engine reads only the canonical path). `keyed: false` in
/admin/access is the correct, operator-adjudicated state. The keyring machinery
remains in the codebase but MUST NOT be reactivated in production: do not mint
through the dashboard keys panel or the TUI keyring surface, and do not restore
the env key — a single minted key flips keyed() back true and the operator is
locked out of his own models again, which is exactly what he ordered removed.
In the unkeyed world: inference answers every TCP-reachable path (loopback, LAN,
tailnet) with no credential; admin routes answer local_operator (loopback +
keyless subnets, three-legged). The mesh ingress is unaffected — pin attestation
never involved bearer keys. Threat-model consequence the operator accepted: any
device on the home wifi or tailnet can run inference; fleet control stays
loopback+LAN by topology, not by credential.

## Keyring production posture (migrated 2026-12-18, commit 21c91b87)

- SUPERSEDED, kept as history: this section's migration-day first bullet said
  loopback-keyless is FALSE in production and every caller presents a ring key.
  The keyed-loopback state was REVERTED the same day by operator decision —
  the adjudicated section below ("loopback-keyless is ON") is the truth, and
  mesh peers authenticate by pin attestation, not minted keys. Read that one.
- loopback-keyless is STARTUP-TIME posture: `reload` re-renders the config but
  does not move the auth wiring. Flipping it needs a restart. Verified live:
  post-reload keyless still answered 200 until the restart.
- The ring lives at $RADIANCE_STATE_DIR/keyring.json (here ~/.cache/empyrean/).
  It is a per-box singleton BY DESIGN — test fixtures must override keyring_path
  or they pollute production state and silently key each other's servers.
- Rotation is the recovery path for everything: lost plaintext, uncertain
  distribution, a key typed into the wrong chat. It is atomic and cheap — the
  old material dies in the same write the new one is minted.
- bootstrap's tombstone means the pre-keyring static fleet.env material can never
  be re-imported — do not resurrect it from backups; mint a replacement instead.

## Aliases deprecated — operator decision 2026-12-19, do not reintroduce

The fleet publishes canonical model ids ONLY. The role-alias layer (default,
coding, fast, vision, moe, executor, tts...) was removed by operator decision:
"I want to run what I choose to run." The layer existed for a small-executor/
large-planner split that measurements killed — the flagship outruns the small
models, so indirection bought nothing and cost everything: invisible demand
redirection (the 2026-12-19 hijack incident), picker noise (40 entries for 16
models), and clients unable to know what actually served. A request naming a
removed alias now fails honestly in milliseconds with the real catalog listed.
Hermes configs on both machines use the canonical qwen4-35b-a3b-disciplined-i4r.
The empyrean hermes plugin keeps its parent-entry filter as defense in depth.

## Host-pin margin — the flagship's loadability is a coin flip (measured 2026-12-19)

disciplined's host pin sits at the edge of what the box can ever free:
pin 10.6-11.1 GiB (host-pool 9216 MiB + prefix-cache tier + tables/embedding)
vs "at most ~10.6-10.9 GiB could ever be made free above the host floor" —
the estimate moves ±300 MiB with desktop load (zen, gnome-software are ~0.7 GiB
each), so identical load attempts succeed or fail on noise. Consequences:

- failed loads are not free: the eviction/pin attempt closes kept compute
  queues (the gfx1200 MES exposure) — memory-tight operation multiplies the
  crash-risk unit. Three failed loads in a row preceded the 2026-12-19 crash.
- priority inversion protects a RESIDENT model but cannot help an EMPTY fleet:
  demand loads whatever fits first, and a failed disciplined load leaves the
  door open for smaller models to take the memory.
- the pin is dominated by host-pool-mib — shrinking it buys margin at decode
  cost (unmeasured — the ceiling-ceremony experiment). prefix-cache-mib is
  part of the pin: 512 MiB is the measured size that fits the harness system
  prefix (485.7 MiB content) AND the margin; 1024 broke loadability.
- operator-side margin levers: closing heavy desktop apps before fleet use,
  the zswap/memlock package in ~/memory-tuning-setup.sh, fewer concurrent
  resident models.

## LAN service posture (2026-12-19, operator directive — do not regress)

The fleet is a network service, not a loopback toy: `host: 0.0.0.0` in fleet.yaml,
and the systemd unit passes `--host 0.0.0.0` explicitly. Clients on the LAN configure
the machine's LAN address directly. The keyless admit is PEER-scoped in the transport
(socket peer, never the attributed one) — since 2026-12-20 the home subnet is inside
it (see the trusted-subnet section); tailnet-direct, docker bridges and every other
network stay keyed, exactly what the keyring is for. (Superseded for the tailnet on 2026-12-20:
`100.64.0.0/10` joined the keyless subnets — see "Trusted-subnet keyless posture" below;
docker bridges and every other network stay keyed.)
The mesh ingress binds loopback always, whatever the operator port binds (hardcoded
in http.cpp — tunnel traffic is local by the time the bridge hands it over).

- serve-script precedence (fixed same day): explicit `--host` beats the yaml's
  server.host, which beats the conservative loopback default. Before the fix the
  render overwrote the yaml key with the CLI default every time — the yaml's host
  was dead config and an operator editing it was editing a lie.
- NEVER edit rx9060xt-serve.sh while a generation is mid-flight: bash reads the
  script lazily by byte offset, an in-place rewrite shifts those offsets, and the
  running interpreter parses garbage and dies — taking the unit down with it
  (incident of this date: "Ready" printed, then a phantom syntax error at the
  case statement). Edit before starting or after the run completes; `bash -n`
  passing proves the file, not the running instance.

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

## gfx1200 MES instability — the real cause of the 2026-12-15 session deaths

NOT memory pressure: three full-chip GPU resets in one day (kernel counter
reset(1)/(2)/(3)), each wedging on KFD compute-queue lifecycle operations —
"MES failed to respond to msg=REMOVE_QUEUE / INVALIDATE_TLBS" — and each
killing the desktop session collaterally (gnome-shell cannot survive losing
its GL context even though gpu_recovery=1 successfully recovers the card).

Root-cause model (upstream-corroborated: ROCm/TheRock #9861/#9279,
mattbucci/2x-R9700 #64, Debian #1118658): host-memory migration (khugepaged,
compaction) invalidating GPU-registered memory forces KFD queue evictions;
long compute waves make MES preemption miss its timeout; on kernels before
~7.3 there is no per-queue reset for gfx12, so every queue fault escalates
to a whole-chip reset. Firmware verified byte-identical to upstream latest —
not the problem. CWSR is on (correct — cwsr_enable=0 guarantees the wedges).

Operational consequences for this fork:

- compute-queue lifecycle is the exposure: server start/stop cycles are the
  risk unit, not tokens. Normal load-use-stop daily use ran 4+ days clean;
  heavy test cycling (ctest GPU torture + kill-testing) preceded all three
  resets. Never run GPU-torture suites on this box while it is in use.
- rad-hillclimb does ~25 load/unload cycles — run it only with the
  mitigation package applied and the user away.
- mitigations packaged in ~/gpu-stability-setup.sh (sudo, idempotent):
  compaction off unevictable pages, numa_balancing off, khugepaged defrag
  off, memlock unlimited (the 3.9 GiB default is under half of what one
  resident qwen38 pins — engine docs already demand memlock=infinity).
- containment arrives with kernel >=7.3 (per-queue reset): watch for it.
- optional experiment if resets continue: HSA_ENABLE_SDMA=0 (the sdma0
  timeout preceded reset 1).

## Engine truths discovered by rad-hillclimb validation (inkling2, 2026-12-15)

- inkling2 supports ONLY bf16/i8 KV cache dtypes — i4r/i6r fail at load with
  'unsupported kv_cache_dtype'. the fleet entry carried i4r for who knows how
  long: it NEVER SERVED. estimation without measurement, caught by the first
  hillclimb baseline probe.
- drafting defaults ON when the container declares a head: inkling2's dflash2
  runs at 'depth 7, this drafter's own operating point' with zero config keys,
  measured accept-rate 0.29. num-speculative-tokens N overrides the depth.
- --spec-ngram is engine-refused on head-carrying containers: 'drafts by prompt
  lookup alone, and this container declares the draft head dflash2'.
- radiance fatal errors print BEFORE the long startup report — a plain tail of
  the log misses the cause. grep for E-lines first when diagnosing serve failures.

## Conversion pipeline truths (measured 2026-12-16, do not re-derive)

- GGUF-SOURCE NORM TRAP — RESOLVED EMPIRICALLY 2026-12-19 (theory inverted, do
  not re-attempt the subtraction fix): llama.cpp's conversion adds +1 to every HF
  `*norm.weight` except `linear_attn.norm`, and production HF-sourced containers
  indeed hold zero-centered bf16 values with the kernel re-adding 1 via `wadd`.
  BUT a gguf-sourced conversion passes norms through as f32 checkpoint bytes, and
  in that encoding the engine consumes them VERBATIM — subtracting 1.0 to match
  production's bf16 convention GARBAGES generation completely (verified by exact
  reversal: one-centered restores coherence; drafted+undrafted outputs then go
  byte-identical). Operational rule: **f32-passthrough norms stay GGUF-verbatim;
  the zero-centered convention belongs to the bf16-storage path only.** The
  precise wadd-vs-dtype mechanism is unmapped — what matters is the f32 rule is
  serve-tested. Cost of getting it wrong: trunk output is pure token soup
  ("irstirstirst" repetition), and an MTP head with off-by-one norms drafts
  semantically wrong — correct trunk output but ZERO acceptance, pure overhead.
- MTP DRAFT HEAD CONVERSION FROM GGUF SHARDS (qwen4exp, working end-to-end
  2026-12-19, disciplined-i4r): blk.40 + nextn tensors convert with
  `--reuse --in-place` past-end extension of the trunk container. The plugin's
  declare is HF-spelling-only (nm.ckpt is pure formatting), so the merge renames
  to `mtp.layers.0.*` spellings; key transforms: eh_proj columns split
  embedding-first [0,2048) / hidden [2048,4096) per-row (Q4_K block-exact,
  production-verified 0.05-0.07 rel. distance vs noise floor 1.15); indexer
  q_proj rows then k_proj rows fused into index_qk_proj; hc down_inject 260-row
  split as trunk; expert monoliths explode per-expert; lm_head duplicated for
  the u2 draft head; `--set text_config.mtp_num_hidden_layers=1` AND
  `--set mtp_num_hidden_layers=1` both required. Verified: 85% acceptance on
  deterministic code, 28% on temp-0.9 creative writing, output byte-identical
  to undrafted, **156 tok/s vs 71.5 undrafted on the same container — 2.19x**.
- hf CLI downloads leak memory at multiple GB per large repo (6.5 GB on a 55 GB
  pull, xet or no xet). Always `HF_HUB_DISABLE_XET=1`, and never run big downloads
  concurrently with big GPU jobs — the combination OOM-killed the engine twice.
  Downloads are chunk-resumable: when in doubt, kill and restart; the leak resets.
- safetensors integrity is provable cheaply: header layout end + 8 + header size
  must equal the file's byte size. rad-prep does this; do it manually before any
  conversion of a hand-downloaded checkpoint.
- calibration Hessians cost ~750 MB/layer resident (fp32, hidden²). A 64-layer
  trunk cannot calibrate in one pass on 32 GB — use `calib-layers: "A:B"` chunks,
  grams write per-layer and union across passes. Corpus processing is fast
  (~29K tokens in 57 s for qwen38) — load time dominates.
- DOMAIN TRAP: Hessians captured from an int8-serving container (any production
  iqr/w8a8 model) are int8-domain and st2gram REFUSES them. Calibration must run
  on the bf16/absmax bootstrap container of the checkpoint being converted —
  the documented flow is load-bearing, do not shortcut it.
- rad-hillclimb memory cap: --memory-cap-gib 10 is right for small dense models;
  tiered MoE incumbents with host pools need 20+ (the harness sanity-gates this
  and prints the correction — believe it).
- control vectors: proven working (inkling: refusals lift, controls unaffected,
  1.7% throughput cost). Per-plugin support: qwen35, qwen4exp, gemma4, inkling2.
  The engine consumes but does NOT derive vectors — derivation is external
  torch-side work. Ships in data/vectors + StillDeadcode/radiance-vectors.

## Calibration mechanics detail (read before any calibrated conversion)

- TWO channels must both be wired, they serve different layers: the config keys
  calib-corpus/calib-dir/calib-layers feed the engine's corpus loop (calib-corpus
  REPLACES the server — the engine self-feeds every document once, then exits
  rc=0; no external prompt driver needed despite what old recipe headers imply),
  while the arch plugin's tap reads ENV VARS ONLY: RADIANCE_CALIB_DIR,
  RADIANCE_CALIB_TOKENS, RADIANCE_<ARCH>_CALIB_LAYERS (per-arch name, e.g.
  RADIANCE_SPARK_CALIB_LAYERS). Set both channels consistently.
- layer slicing: all slices write to the SAME grams dir — files are per-layer
  and disjoint across slices, then ONE st2gram pass digests everything.
- st2gram inflates ~2x: input is packed upper triangle, output is full k×k f32
  per linear (hard-linked where linears share a matrix). Budget disk: spark-4b
  36 layers ≈ 20 GB digested. Put grams on a big volume, not home.
- hessian memory scales hidden²: qwen38 (hidden 5120) 750 MB/layer, spark
  (2560) 533 MB/layer. Slice sizing = avail_ram / per-layer cost.
- conversion recipes are ground truth: the in-tree recipes byte-match what
  publishers (StillDeadcode) actually used, and recipe headers document exact
  invocations including --draft-model repos. Read the header before converting.
  NOTE the spark recipe needs `--set quantization_config.quant_method=w8a8
  --set quantization_config.fmt=fwht128` — without them the container declares
  the wrong arch and the conversion fails at declare with a misleading
  'output.weight declared bf16' error.
- a conversion whose log ends mid-progress is not necessarily failed — the
  serve test is the only ground truth (seen twice now).
- spark25 calibration capture is NONDETERMINISTIC: identical reruns can yield
  all-zero Hessians for a contiguous tail of layers (0-3 fine/4 partial/5-11
  zero in one run, all-fine in the next). Write path is synchronous; suspected
  buffer-planner/tap interaction. MITIGATION IS CHEAP AND MANDATORY: scan the
  diagonal of every gram file for nonzero before converting; recapture any
  zeroed slice. libquant detects degenerate Hessians and falls back to RTN
  honestly, so a bad capture degrades quality rather than failing loudly.
- spark25 writes final RADGRAM2 .bin files directly from the tap — st2gram is
  only for plugins emitting packed-triangle .safetensors (qwen35 family).
  GPTQ conversion is HEAVY CPU: ~8 cores pinned for hours on a 4B/36-layer
  model. Plan conversions as overnight-class jobs, GPU-free but CPU-bound.

## Streaming tool-call emission (changed 2026-12-16 — do not regress)

Chat-streaming tool calls emit WHOLE in one delta when the call closes;
fragments are never streamed progressively. This is load-bearing: a
truncated-at-ceiling reply (finish "length") must never put partial
arguments on the wire, or any client persisting them bricks its own
conversation at the next request ("arguments is not JSON"). Tests that
assert progressive argument granularity are wrong by design now.
The Anthropic stream now follows the same rule: its tool_use block
opens only when the call closes and carries the whole arguments object
in one input_json_delta. The Responses stream keeps its own contract:
progressive function_call_arguments.delta events, with a truncated call
marked as an incomplete item in the terminal response.

## Ceiling behavior verified live (2026-12-16)

- prompt+completion == max_model_len EXACTLY when length-truncated (reproducible).
- Upfront refusal fires only when the prompt leaves ZERO room: 400 with
  code "context_length_exceeded" (the string hermes's classifier maps to
  compress-not-failover) — the seam is deliberate, keep it.
- finish=length mid-tool-call no longer emits the partial call (see above).

## VRAM retention-leak telemetry (added 2026-12-18, leak ledger)

- Engines register owner birth/death in the device layer; `/admin/fleet` exposes
  `orphaned_device_bytes` + `orphaned_by_owner` ONLY when nonzero — a dead owner still
  holding device memory past the 10 s settle grace. Never present in healthy operation.
- If it appears: the owner id keys back to the model through the load logs (`model X:
  loading` lines bracket the engine's lifetime); the unload path also RAD_WARNs per orphan
  once a card empties. That is the diagnosis path for the 15.4 GiB retention incident
  class — no longer restart-and-shrug.
- Blind spot by design: allocations bypassing rad_dev_alloc (kernel plugins calling
  hipMalloc directly) are invisible to this as to all internal accounting.

## loopback-keyless is ON — operator-adjudicated posture, do not re-litigate (2026-12-18)

The keyed-loopback migration was REVERTED by operator decision after a day of living in it.
The reasoning, recorded so no future session re-closes the gate "helpfully":

- On this deployment (single-user workstation, loopback-only bind, mesh of machines the
  operator personally owns) the bearer key defended against almost nothing: same-user
  malware reads fleet.env anyway (the prefix-cache posture analysis already said so),
  browser drive-by is refused by the three-legged loopback test itself (foreign-Origin
  POSTs get 401 even keyless — verified live), and there are no other users on the box.
- The measured cost was operator friction — blocked dashboards, dead keys, dialog loops.
  Security that blocks the legitimate operator is negative-value security.
- ADR-0076's end-state was ALWAYS keyless-local + pin-scoped mesh (its §5 says so). The
  keyed-loopback state was an intermediate artifact of the migration, not the destination.
- HONEST COST OF THIS POSTURE: mesh peers arriving through the tunnel bridge are keyless
  full operators (the bridge forwards to loopback, indistinguishable from the local
  operator). Accepted because both machines are the operator's own; the proper close is
  pin-binding (ADR-0076), which scopes mesh peers by handshake identity with NO bearer
  keys anywhere. That implementation is the security roadmap's actual priority.
- The keyring itself is NOT dead machinery: it is the correct answer for a bind that ever
  widens to the LAN, for non-mesh clients, and for future peers that are not the
  operator's own machines. It stays in the tree, tested, dormant — do not remove it,
  do not re-enable keyed loopback without an explicit operator instruction.

## Loopback-Origin admit (2026-12-21, commit e8f0b324 — do not regress)

The foreign-Origin leg of the keyless operator guard has one refinement: a page
whose Origin authority is itself loopback (localhost / 127.x / [::1], any port) is
NOT foreign — the browser derives Origin from the page's own URL, so a loopback
origin is unforgeable proof the page was served from this machine (the operator's
own proxies/dev tooling; the agent browser-preview proxy rewrites Host upstream,
which is what surfaced this). Remote pages, rebinding pages (attacker-name
authority), and "null" origins are refused exactly as before, and the socket/Host
legs still gate everything — the refinement never admits by itself. Pinned by
server_test's local_operator_admits_a_loopback_origin_through_a_rewriting_proxy.
Symptom if ever regressed: dashboard reads fine but every POST action (analyze,
install, choose, unload) 403s with "admin routes answer the local operator only".

## Trusted-subnet keyless posture (2026-12-20, operator directive — commit 3f4f1751)

`--keyless-subnet` / `server.keyless-subnet` widens the one keyless admit: peers inside a
configured network count as the local operator under the same three legs as loopback
(no foreign Origin; a Host naming the box — an IP literal inside a keyless subnet passes,
which is how the box's own LAN address passes). Production carries `192.168.1.0/24`.

- The operator's words: keys optional on the subnet — "I dont think anyone on my network
  would do anything malicious, and that would be the easisest way to connect" — while
  tailnet/vallum keep auth. Anyone who joins the home wifi IS a full operator under this
  posture; that is the accepted risk, do not re-litigate it.
- SUPERSEDED 2026-12-20 (operator directive — "the dashboard won't let me use it without
  an api key, disable that shit"): with keys retired entirely, the keyed tailnet-direct
  posture had become a lockout no credential could ever open — the dashboard degraded to
  its "start it with an API key" message, a keyed-era leftover. `100.64.0.0/10` (tailscale
  CGNAT) is now in production keyless-subnet beside the home LAN: any tailnet peer is the
  local operator under the same three legs. The tailnet is the operator's own devices —
  same accepted-risk shape as the wifi, do not re-litigate. Verified live post-restart:
  tailnet /history, /v1/models, /admin/fleet all answer keyless 200.
- What it does NOT change, verified live: the docker bridge stays keyed, foreign-Origin and
  rebinding-Host are refused on every network, and the mesh ingress never reads the list —
  socket identity grants nothing there whatever it carries.
- The pairing rule is fail-fast: keyless-subnet without loopback-keyless refuses at startup.
  A subnet-only admit is no boundary — a local user dials the box's LAN address and becomes
  a subnet peer at will (source-address selection makes local delivery present the interface
  address, not loopback — the same reason the box reaching itself by its LAN IP is a subnet
  peer, and needs the subnets to be admitted).
- v4-mapped v6 sockets read as the v4 peer they are; families must agree in both legs.
  The end-to-end pin is transport_test's keyless_subnet_admits_the_lan_socket... —
  the neighbor-/32 control discriminates the peer's identity, trust no test without it.
- STARTUP-TIME, same as loopback-keyless: OperatorView is constructor-built, so changing
  the list needs a fleet restart; reload does not move it.

## Agent operations key (added 2026-12-18 — dormant since KEYS RETIRED 2026-12-19)

> CURRENT POSTURE: production is keyless; agent sessions reach the fleet through loopback/LAN.
> This section documents the dormant keyring workflow if keys are ever restored.

- `~/.config/empyrean/devin-test.env` (0600, sourceable) holds the `devin-test` operator
  key — the credential agent sessions use for fleet operations. Source it instead of
  minting ephemeral keys or borrowing workstation-tooling; if it ever leaks, ROTATE it
  (`POST /admin/keys/devin-test/rotate`), don't delete-and-remint.
- `operator-main` was minted and revoked unsaved — the operator mints their own key
  when production-ready; the ring must never carry agent-minted dead weight.
- `#key=` launcher handoff: hash-only navigation reuses the dashboard tab without
  reloading — the handoff fires on hashchange (bfa45c1a). A 401 with a stored key
  renders "Stored key refused" in the dialog — different from the no-key prompt.

## Memory subsystem — LIVE IN PRODUCTION (verified end-to-end 2026-12-17)

- fleet.yaml carries `memory-url: "http://127.0.0.1:18100"` in the server block; the sidecar
  runs as systemd user service `rad-memory.service` (scripts/rad-memory serve) against the
  durable USB store at /mnt/usb-*/radiance-memory/memory.sqlite. Verified: fact planted in
  one conversation recalled verbatim in a fresh conversation (codeword test), foreign
  namespaces answer UNKNOWN (isolation holds).
- Integration bug found by live verification, fixed: the engine's status probe used
  loopback_post_json against the sidecar's GET-only endpoint — in-process tests never covered
  the probe, only augment/archive. loopback_get exists now; the probe contract is pinned by
  memory_test.cpp::memory_status_probe_is_a_get (run via rad_suite_server, ctest -R memory).
- pid-identity checks must strip the " (deleted)" readlink suffix: rebuilding the engine
  binary while the fleet runs makes the running server read as "radiance (deleted)", an
  exact-match check hides it, and a second server duplicated port 8098 in production. Fixed
  in rx9060xt-serve.sh is_alive and radtui isPidAlive, regression-tested in radtui.
- qwen38 probes: reasoning tokens consume max_tokens — a 30-token probe with reasoning on
  returns EMPTY content. For short programmatic probes always pass reasoning_effort: none.
- project scoping exists (2026-12-23, commit 5b7c2976): entries archived under a harness
  system-prompt working-directory declaration are scoped to that repo (git-toplevel key),
  cross-project bleed is filtered at retrieval, radiance_memory.global_tier:true restores
  unscoped recall, pre-existing rows stay global. Detection reads ONLY explicit cwd
  declarations in system messages — a path in conversation text is never a scope. If the
  sidecar is ever re-enabled this is the isolation primitive; OMH remains the production
  memory path.
- the memory store is a sqlite file — verification/test pollution is cleaned with
  `rad-memory forget <namespace> --yes`; check `SELECT namespace, content FROM entries`
  before assuming any entry is real user data.

## Nanbeige DFlash2 — SHELVED 2026-12-16 (branch `nanbeige-df2-wip`, commit d4099f50)

The vendor's official drafter was integrated and is BROKEN in a narrow, well-mapped way.
Resume from the branch, not from scratch. Containers on USB: `nanbeige-3b-iq8r-df2.rad`
(u2 head — the broken first attempt) and `nanbeige-3b-iq8r-df2i8.rad` (i8 head, gemma idiom).
Drafter checkpoint clone: /tmp/nanbeige-dflash2 (VOLATILE — re-clone Nanbeige/Nanbeige4.3-3B-Dflash2).

Verified correct (do not re-verify): tap positions AND values vs HF reference (rms ~1% agreement,
including the loop boundary); weight conversion bit-exact on all passthrough tensors, correct
gate/up fusion; metadata; activation quantization error 0.22% rel (fwht rotation handles the
30k-magnitude activation outliers fine); trunk output exactness (speculation verifies).

The bug: draft proposals are rare-token noise ('inwon', 'yclerView', acceptance ~0.002), so the
corruption is INSIDE the 5-layer draft compute, not its inputs. Dead ends already eliminated:
the u2 draft head (50% error but fixing it changed nothing); fold semantics (killed all folding,
no change); rope theta (matches); kernel-level w_thead direct mode hits an upstream
kernel-selection bug (logits_gemm_i8 refuses at issue — "selected wrongly").

RESOLUTION (2026-12-17, post-2.10.1-merge): the upstream llama_fp8 plugin now implements
nanbeige-df2 natively and CORRECTLY — measured draft_accept 0.29 with healthy per-position
decay (106/72/49/31/23 at positions 1-5) on production, even with the ORIGINAL u2-head
container nanbeige-3b-iq8r-df2.rad. The bug was therefore in the fork's wip-branch in-plugin
wiring, not the containers or the concept; the wip branch is now archaeological only. The
upstream recipe uses the u2 head — the "u2 is broken" theory was wrong. nanbeige df2 is
OPERATIONAL: 104 tok/s measured on the fibonacci-code probe (drafting active at depth 7).

The resume experiment, fully staged: compare radiance's df_c internal projection against the
offline reference (reference hidden states at /tmp/ref_inputs.npy volatile — regenerate with
/tmp/ref_hooks.py pattern: forward hooks on each physical layer, 44 captures in unrolled order).
Authoritative implementation semantics: sglang python/sglang/srt/models/dflash.py — notably
"DFlash uses hidden states AFTER each selected target layer (HF-style)" which confirmed the
tap convention, and "the draft has no head of its own" (the copy is a conversion artifact).

## Tuning discipline — the vendored inference-optimisation skill (added 2026-12-19)

- `.agents/skills/inference-optimisation/` (MIT, sybil-solutions, vendored with
  LICENSE.upstream) is the methodology reference for ANY serving-speed tuning work:
  ceilings first, one lever per experiment, interleaved controls, >=6 samples/median,
  memory-cap watchdog, lossless-vs-lossy labelling, qualify before publishing.
  rad-hillclimb is the machine implementation of the same loop for this engine —
  they are sibling expressions of one discipline; when they disagree in detail the
  hillclimb's engine-specific memory/gates win, but the skill's measurement hygiene
  (noise control, warmup discards, environment freezing) is authoritative everywhere,
  including hand-run measurement ceremonies like leaderboard submissions.
- Posture note for this box's MoE serving (measured 2026-12-19, disciplined-i4r): a 35B-A3B
  at ~3B active params drafting depth-3 MTP lands 114-156 tok/s decode. The theoretical
  ceiling decomposition for expert-tiered placement (VRAM-resident expert fraction vs
  PCIe-served host fraction per token) is NOT yet computed — do it before claiming any
  config is near-optimal; the skill's ceilings.md is the method. USB-vs-NVMe container
  placement showed NO steady-state decode difference once the expert pool is warm (pool
  hits hide disk); cold-load time is the real cost (85s USB vs 16s NVMe).

## rad-hillclimb scenario memory and fidelity packs (added 2026-12-16)

- Measurement runs write `SCENARIO.json` immediately and `BASELINE_REFERENCE.json` once a
  servable baseline exists; full hillclimbs add `WINNER_FIDELITY.json`. Writes are atomic
  tmp+fsync+replace. Do not edit them post hoc — they are evidence artifacts, not reports.
- Scenario memory lives in `~/.cache/radiance/hillclimb-memory.jsonl` by default
  (`--memory-file`, `--no-memory` to disable). It is scoped to machine + model identity +
  content-hashed runtime + exact workload. Runtime hashing covers the radiance binary,
  plugins, `.rkb` bundles, tune caches, and the hillclimb script itself; expect roughly a
  second of preflight hashing on NVMe.
- Memory never skips merely because a mutation was slow. The only automatic skip is a
  deterministic engine refusal for the exact mutation in the same exact base config.
  Capacity/OOM-looking failures are deliberately never hard negative memory.
- Gate logprob deltas are diagnostic fidelity evidence only, not a numeric tolerance gate:
  mathematically lossless reduction reordering can move low bits. Token-id equality and
  byte equality remain the hard witnesses.

## Dashboard operator GUI (added 2026-12-17)

- The dashboard is now a control surface, not just observability: load/park/unload/pin/unpin
  run through POST /admin/models/:name/:action from the overview table and the model page header
  (components/model-actions.tsx is the single implementation — keep both surfaces on it).
- After ANY dashboard rebuild, BOTH artifacts must be re-recorded in the same commit or ctest fails:
  `npm run embed` (writes core/server/dashboard_page.h) then
  `tests/artifact_sums.sh . --record core/server/dashboard_page.h` (tests/ARTIFACTS).
  `dashboard_page` checks source-vs-header drift; `artifact_sums` hashes the header itself.
- Write-action safety rules are deliberate: load/pin/unpin no confirm; park/unload always confirm
  with in-flight counts; unload disabled while pinned (server would 409); everything disabled
  while the model is transitional or a local action is in flight; actions hidden entirely when
  the fleet scope is refused (keyless remote view is read-only by engine rule).
- Engine already enforces the browser-write security posture: mutating admin routes are
  loopback-or-key always, foreign-Origin is refused on every route even keyless-remote —
  do not weaken either leg for convenience.
- Logs page: GET /admin/logs serves the in-process ring (1024 entries, seq-numbered,
  since/tail params; capture point is log_emit in core/util/rad_util.cpp). The page polls
  incrementally with since — never re-fetch wholesale. The ring is process-local and
  ephemeral; the on-disk log stays the durable record.
- Access page: GET /admin/access answers bind/port/key posture plus the machine's interface
  addresses (server::lan_addresses in http.cpp) — the dashboard cannot enumerate interfaces.
  reach is loopback/interface/network; an interface bind answers on that address ONLY, never
  loopback. The page is observability by design: rebinding is a server restart, which a page
  the server serves cannot perform — that control stays with radtui's network tab.

## Upstream 2.10.x merge notes (2026-12-17)

- moe_iqr wide-K dispatch: upstream's rewritten heuristic taken wholesale; our wgp16-specific
  condition (N>=3072, N%64==0 -> narrow) was dropped. If MoE decode perf regresses vs pre-merge,
  re-tune with rad-hillclimb before re-adding fork-local dispatch.
- gemm_iqr m16 dispatch is a UNION: wgp16 fast path first, then upstream's widened
  N>=4096 || (N>=2048 && nkb<=8) condition. Hillclimb can re-verify.
- nanbeige df2: upstream's path runs the trunk through arch/llama_fp8 (loop-aware KV slots),
  NOT arch/nanbeige (which declares draft_depth=0 and refuses drafting). The shelved
  nanbeige-df2-wip branch's in-plugin wiring is superseded — after merge verification, test the
  upstream recipe path (u2 draft head, codes=i8 group=256 fwht128) instead of resuming the
  branch debugging. Upstream recipe: data/recipes/nanbeige4.3-3b-iq8r-df2.recipe.
- ABI is 51: all plugins must be rebuilt; stale .so files fail silently in odd ways.
- arch/nanbeige DELETED at the 2.10 merge: upstream's llama_fp8 subsumes the looped trunk
  (num_loops metadata, loop_final_norm, distinct KV per loop, logical tap mapping) AND claims
  the nanbeige registration keys — the plugins cannot coexist. Verified empirically: the existing
  iq8r container loads under llama_fp8 and generates correctly (Paris test). nanbeige.cpp
  history lives on the nanbeige-df2-wip branch only.

## 2.10.x merge outcome (2026-12-17, commit a37e78b9 + f1642b36)

Merged upstream 2.10.0+2.10.1 (fb0b4a3c). Production restarted onto it and validated:
qwen38 loads in ~12s and generates coherently, memory recall verified live, streaming
verified, system_fingerprint radiance-2.10.1.

- the fork's arch/nanbeige plugin is DELETED: upstream's llama_fp8 now claims
  model_type nanbeige (loop support complete) and double-registration fatals startup.
  Verified empirically: our nanbeige containers load and generate correctly under it.
- kbench fixture failures in the gpu tier are UPSTREAM-INHERENT, not merge damage:
  kvi8 stride refusals and hc_read M=16/32 numeric divergence are in files the fork
  never touches; hc_read is confirmed upstream bug #1363. quant_tcq is just slow.
- UPSTREAM 2.10.1 CAVEAT: issue #1389 — Qwen4-35B-A3B iq4r-v4 fails to START on
  gfx12xx ("device bands resolved to no kernel", trellis experts). Untested on this
  box: qwen4 loads may fail loudly at startup — that is upstream, not the fork.
  qwen38 (the production critical path) is unaffected.
- serve script race fixed: readiness loop used is_alive (exe check) on a fresh child,
  which false-negatives during the nohup exec window and once deleted a healthy
  server's pid file. It now uses kill -0 in that loop (correct: pid is a direct
  child, recycling impossible).
- memory compactor 401s FIXED (same commit series): load_radiance_key() returned the bare
  key, upstream_json writes the authorization header verbatim, and the engine requires
  'Bearer <key>' — so background compactions 401'd while request-path augments (inheriting
  the client's full header) worked. load_radiance_authorization() now prefixes Bearer;
  regression coverage in --selftest.
- pre-merge binary backup at /tmp/radiance-premerge-backup (volatile, /tmp) —
  rollback = copy over build/bin/radiance + restart.

## Memory compactor — second known issue (documented 2026-12-18, unfixed)

Beyond the 401 auth bug (fixed), compaction can fail with upstream 500 "prompt does not
fit the KV cache": the compactor's batch sizing is blind to the serving model's context.
Observed when nanbeige (16K ctx) was the engine's default during df2 testing — the batch
plus 700 max_tokens exceeded capacity. In normal operation the default alias routes to
qwen38 (64K), where batches fit comfortably. Trigger condition is narrow (small-ctx model
as default when a compaction comes due); proper fix is sizing batches against the target
model's actual context, or a --memory-model pin in the systemd unit. The TUI settings
view now surfaces compactor_errors, so recurrence is visible rather than silent.

## Dogfooding round 2026-12-18 — what was fixed and what was learned

Fixed (all committed):
- dashboard key handoff: `scripts/rx9060xt-serve.sh dashboard` opens the operator UI with
  the key in the URL fragment (never sent to server/logs); the page moves it to
  localStorage and strips it from history. The dialog now says where the key lives.
- fleet per-model keys misplaced under server:/memory: now produce "X is a per-model key;
  put it under the model or defaults:" — before, a bare "not a server key".
- memory retrieval relevance gating: bm25 floor -4.0 OR term coverage (>=2 terms, >=50%).
  Formatting tokens (one/word/sentence/answer/brief/short/paragraph) are stopwords now —
  they cross-match every similarly-phrased probe past the bm25 floor. Verified: novel
  questions inject NOTHING (prompt 20 tokens vs 400+ before), genuine recall unaffected.

Operational lessons:
- NEVER verify memory behavior with semantically-self-referential probes: every probe
  archives itself, so the second run of any probe matches the first — measurement is
  confounded by design. Use fresh topics each time, or measure retrieve() directly.
- bm25 scores are corpus-scale dependent: a floor calibrated on the production store
  (thousands of entries) breaks tiny test stores. The term-coverage path is the
  corpus-independent half of the gate — do not remove it.
- test pollution accumulates in the default memory namespace (capital-of-X probes etc).
  It is mostly harmless now that the gate filters noise; selective cleanup is possible
  but delicate (real user data shares the namespace) — compaction distills it over time.
- preload/ttl/park are DEFAULTS-or-model keys, warm-up is a SERVER key — the strict
  validator tells you at file:line when you guess wrong, and now says where they belong.

## ADR-0076 mesh attestation — LIVE IN PRODUCTION (deployed 2026-12-18)

- Port layout: 8098 main (keyless loopback operator — adjudicated posture), 8099 mesh
  ingress (never keyless — pin attestation or bearer keys only, no socket identity).
- radcore-tunnel.service (systemd user) serves `tunnel serve --listen 0.0.0.0:9443
  --target 127.0.0.1:8099 --mesh-attest`. Mesh peers authenticate by handshake identity
  alone — no bearer keys needed inside the tunnel (they compose harmlessly if presented).
- Pins are keyring entries: `/admin/pins` register/list/revoke, plaintext public material,
  service or operator scope. `radcore tunnel pin-fingerprints` prints exactly what to
  register for a new peer. Fingerprint = SHA3-256 of the canonical `vallum1:` public line.
- The provenance token at ~/.cache/empyrean/mesh-provenance (0600) is provisioned once by
  radcore at tunnel-serve startup; the fleet reads it lazily. If attestation fails
  everywhere, check that file exists and matches what radcore reads — never regenerate it
  while the fleet runs expecting the old one.
- Connections without a valid VALLUM-ATTEST prelude on 8099 close silently (byte-by-byte
  reader never consumes client HTTP). A plaintext HTTP probe of 8099 getting disconnected
  is correct behavior, not a bug.
- Revocation is immediate per-request — deleting a pin kills its authority on the very
  next request, connections already open included.

## API privacy posture (decided 2026-12-18, deployed — do not regress)

Machine-local paths never cross the fleet API. /v1/models historically stuffed
the .rad filesystem path into the OpenAI model-card `root` field — operator
username and home layout in every reply. The field is gone; nothing consumed it
(dashboard, TUI, hermes, OMH all audited). Any new surface must be checked for
paths, usernames, LAN/tailscale topology, and machine names before it ships —
the product trajectory is public release, and what the API leaks is what every
operator's browser, tunnel peer, and LAN neighbor can read.

/admin/fleet carries mesh_sessions (written by empyrean-mesh, read by the engine
from ~/.config/empyrean/mesh/tunnel-sessions.json — XDG_CONFIG_HOME respected).
The minimization is deliberate: counts and timing yes, the attested pin
truncated to its 8-char pinprint, the protocol peer-hint NOT forwarded, no IPs.
Fields appear only when there is something to say (the orphan-ledger semantic).

Fleet restart operational truth (learned the hard way this deployment): the pid
file can go stale with the real fleet still running — `stop` then reports stale
and does nothing, and `start` refuses on VRAM. Verify with pgrep -fa bin/empyrean
and check /proc/<pid>/exe before terminating by hand; graceful SIGTERM takes
30-60s (prefix-cache persistence flushes on exit).

Divergence-shape telemetry (added 2026-12-24, adjudicated against this posture):
the per-request stats carry hit_tip/hit_end as 48-bit-truncated chained hashes
in hex plus hit_cont/hit_linear — position identities only, never content. The
exposure analysis: a chained hash is non-reversible, and confirming a guessed
prefix requires already knowing the exact full token chain up to that point, so
the oracle yields nothing the guesser did not bring. Correlation of requests
sharing a chain was already possible through prompt sizes, timing, and client-
set session_id; the hashes add precision to linkage, not a new category. No
paths, usernames, topology, or machine names. The pipeline is prefix.cpp ->
scheduler admission capture -> stats json -> history.cpp telemetry queue ->
fleet alpha-events.jsonl; mem_test/history_test pin the semantics. Do not widen
the truncation or add raw content — the linkage math does not need more bits.

## Priority IS eviction rank — production incident 2026-12-19 (do not re-derive)

- fleet.cpp room-planning admits eviction of resident `r` only when
  `r.priority <= incoming.priority` — priority is not a hint, it is the pecking
  order. Equal priority evicts each other (mutual thrash possible).
- THE INCIDENT: qwen38 at priority 10 + years of stale harness sessions bound to
  it = every stray background message lawfully evicted the operator's actively
  chosen model. disciplined was evicted 4 lines after a 71.7s cold load; in the
  thrash boot ZERO requests ever completed (clients time out during cold loads).
  On a 32 GB box the two flagships are mutually exclusive (host-pin floor), so
  eviction is terminal, not momentary — the evicted model cannot even reload.
- The fix is configuration, not code: the crown model carries priority 10, the
  second flagship 5. Post-fix verification: stale qwen38 demand against resident
  disciplined fails honestly in milliseconds. When the crown changes hands the
  priorities must be re-crowned in the same edit — it is part of the ceremony.
- warm-up is a START-only self-loader that ignores what anyone actually wants —
  operator posture is `warm-up: false`; nothing may load unasked.

## The choose contract — fleet-native atomic model selection (2026-12-20)

- "Operator chooses a model" is a FLEET use case, not a client-side sequence:
  POST /admin/models/<id>/choose atomically pins the target, clears other pins,
  marks engine-owning others retiring, and demands the load — under one mutex.
  It returns in milliseconds; the load completes asynchronously and inference
  demand joins it in-flight. TUI/dashboard/hermes are thin gestures over this
  endpoint — none may reimplement pin/unpin/evict ordering.
- fleet.yaml deliberately carries NO pin (operator decision after the 2026-12-19
  orphaned-fleet incident): there is no permanent default model. Runtime choose is
  the pin's only owner — once chosen, that resident is immune to eviction AND ttl
  until the next explicit choose. Do not re-add a configured pin without an explicit
  operator directive.
- The hermes side lives in a GENERAL plugin (empyrean-choice, vendored in
  engine/integrations/hermes/) on the sanctioned pre_api_request seam — aux
  traffic (vision/compression/titles) is structurally excluded upstream, and
  only interactive platforms (cli/tui/acp/desktop) choose. The model-provider
  plugin is pure wire semantics; lifecycle logic does not belong in it.
- CONFIG FOSSILS BREAK PROVIDER RESOLUTION: a stale providers.empyrean yaml
  section or model.base_url captures resolution as provider 'custom' BEFORE the
  plugin is consulted, and the follower's provider gate then never passes.
  Both machines were cleaned 2026-12-20; if the follower ever goes silent,
  check resolution identity first, not the plugin.
- hermes resolves context length by probing the engine's /v1/models payload —
  never set model.context_length in config; the probe owns the truth so ceiling
  changes propagate with zero edits (skygyard's 65536 fossil removed).
- INCIDENT 2026-12-20: two fleet generations died MID-LOAD of disciplined
  (one at 8/19.2 GiB read, one at load-completion) with no shutdown sequence —
  externally-killed loader signature (OOM or queue wedge), kernel evidence
  unavailable without sudo. Restarts were most plausibly the operator. The
  margin documentation below applies: memory-tight operation manufactures
  crash exposure. Fleet restored cleanly on the third attempt with 19 GiB free.

## Refusal semantics — pinned_conflict vs insufficient_memory (2026-12-20)

- Memory-verdict failures carry their KIND: pinned_conflict when a pinned keeper
  causes the shortfall (deterministic-until-the-operator-acts — fails in seconds),
  insufficient_memory for transient pressure (keeps the front's wait-and-hope —
  memory genuinely frees as apps close, work finishes, or a choose transition
  retires the outgoing resident). The front keys the wait EXACTLY on
  insufficient_memory; any new memory-class code silently changes wait behavior.
- Measured why this matters: before the kind existed, a demand on a pin-conflicted
  model pended 4m50s and died unanswered; after, the same demand refuses in 3.66s
  with HTTP 503, code pinned_conflict, and a message naming the chosen resident,
  what it counts, and the remedy (choose deliberately / activate in the TUI).
- unsupported is reserved for genuinely-unsupported containers (dtype/kernel/schema);
  it was previously misapplied to memory verdicts, which also misread as permanent
  in the retry logic.
- CARD RENDERING (2026-12-23): pinned_conflict/insufficient_memory render the model
  COLD, never failed, on /v1/models and /admin/fleet — the model is healthy, red means
  breakage again. The rendering is display-only (shown_state in front.cpp, the same
  shaping in Fleet::status); the retry window and the waiters' refusal still read the
  front's raw state, and the card keeps the refusal detail in its error fields.

## Fleet supervision — empyrean-fleet.service (2026-12-20)

- The fleet is systemd-owned and enabled at login: Type=forking on the sanctioned
  serve script, Restart=on-failure, RestartSec=60, StartLimit 3-per-10min. The bounded discipline
  is deliberate: the mid-load death class is externally-caused (memory pressure /
  queue wedge) and naive restart AMPLIFIES it — two generations died in a row that
  way. 3 strikes then honest failure for the operator.
- There is no parallel control plane: TUI/CLI fleet lifecycle and fleet-native model
  activation go through systemctl. Direct serve-script starts are for deliberate
  development use only; the script now serializes starts with a flock and removes
  pid/meta only when they still name the failing generation.
- empyrean-tui.service is ARCHIVED (empyrean-tui.service.archived-20261220): it was
  the fleet unit in disguise (fleet lifecycle captive to a TUI process) and pointed
  at the pre-monorepo scratch tree. A TUI is interactive, not a daemon.
- empyrean-mesh.service repointed to the monorepo binary on both machines; wire
  parity holds (both sides Dec-19 build). radcore compat symlink in ~/.local/bin
  also repointed — it still referenced the scratch tree.
- empyrean-memory.service now also runs from the monorepo WorkingDirectory
  (/home/mo/projects/empyrean/engine); the scratch tree must not be load-bearing.

## Serving-surface truths (2026-12-23, commits 6e156acd / 37398d9c)

- Cold-load heartbeats carry progress: a streaming request waiting through a load gets
  ': loading model X (reading weights 9.01 GiB of 19.23 GiB)' at keepalive cadence —
  Front::set_progress_hook fed by Fleet::load_progress_text off the engine's
  load-progress atomics; virtual ids resolve to the member mid-load. Non-streaming
  requests are unchanged (they cannot emit mid-response anyway).
- context_length_exceeded is pre-flight and structured: HTTP 400 in milliseconds with
  n_prompt_tokens AND n_ctx — the scheduler's true per-sequence bound (pool_tokens_ when
  the KV cache sizes below the configured context, else the ceiling), exposed through
  IScheduler::sequence_capacity. Clients auto-compact against n_ctx; never compact to
  the configured max-model-len blindly, the pool can be the tighter bound.

## intel_iommu=pt — prepared, awaiting an operator reboot (2026-12-23)

The fleet's own startup report measures IOMMU translation (DMA-FQ, 4 KiB pages) at
10-21% of prefill cost on host-pooled MoE models — qwen4 streams 8.99 GiB of pooled
experts across PCIe every step. `~/intel-iommu-pt-setup.sh` (sudo, idempotent, tested
logic) adds intel_iommu=pt to GRUB_CMDLINE_LINUX_DEFAULT and update-grubs; it does NOT
reboot — the operator picks the moment. The box's amd_iommu=off is a no-op on the Intel
i5-14400F and stays. Verify post-reboot: /proc/cmdline carries the param and the
startup report's 'iommu-translated' note is gone.

## Mitigation package APPLIED (2026-12-20 — supersedes "unapplied" notes above)

- memory-tuning-setup.sh + gpu-stability-setup.sh both ran clean: zswap zstd 20%
  pool, 8G NVMe swapfile at priority 10 (the 1.9G partition swap was FULL — the box
  had no reclamation machinery at all), swappiness 60, compaction/khugepaged-defrag
  migration triggers off.
- CAVEAT: memlock unlimited is login-time — the fleet keeps its degraded-capped
  pinning until the operator's next login spawns a fresh session. No reboot needed,
  just re-login (then `systemctl --user restart empyrean-fleet` to pick it up).
- Expected effect, unverified by design (load cycles are crash exposure — daily
  operation is the test): effective freeable memory during loads expands because
  cold desktop pages can actually be reclaimed now; the margin coin-flip should
  quiet. If load failures continue at the same rate, the diagnosis shifts back
  toward the queue-wedge class — report what you see.
- POST-REBOOT AUDIT + REPAIR 2026-12-19: the gpu-stability files had been removed
  by an operator `sudo rm` at 15:28 before the reboot, so compaction and
  khugepaged defrag came back at 1; `99-ods.conf` also beat the script's original
  `80-memory-tuning.conf`, leaving swappiness at 10. At 17:26 the mitigation was
  reapplied through polkit: compaction/numa_balancing/khugepaged-defrag are live
  and persistent at 0, and swappiness now persists from
  `/etc/sysctl.d/99-z-memory-tuning.conf`, which sorts after `99-ods.conf`.
  Linger keeps `systemd --user` alive across ordinary logout, so a full reboot was
  used; post-reboot verification at 17:35 shows user manager and fleet memlock
  unlimited, no engine memlock warning, VmLck 12.8 GiB with VmSwap 0, zero memory
  pressure, 9 auto checkpoint slots, the persisted cache loading 7680 entries in
  0.5s, and the sidecar saving the new generation in about a second. The package
  is now fully live; judge future load failures against this baseline.
