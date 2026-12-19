# Fork discipline: radiance-rx9060xt

This repo is a fork of upstream Radiance (codeberg.org/StillDeadcode/radiance)
carrying rx9060xt-specific deployment, tuning, and tooling work. This document
is the discipline for keeping the fork healthy across upstream releases.

## Topology

```
origin  = codeberg.org/StillDeadcode/radiance   (upstream, read-only for us)
github  = github.com/KidIkaros/radiance-rx9060xt (our fork's public home)
branch  = fork/rx9060xt-opt                      (all fork work lives here)
```

Never commit fork work to `main` — `main` should track upstream exactly, so
`git merge-base` always tells the truth about what we carry.

## What the fork owns (and what it must never silently own)

Three layers, in increasing rebase-risk order:

1. **Pure additions** — zero conflict risk, upstream never touches these paths:
   - `deploy/rx9060xt/` (fleet.yaml, presets, tune cache)
   - `scripts/rx9060xt-serve.sh` and the other operational scripts
   - `tools/rad_autotune.cpp`
   - `AGENTS.md`, `FORK_OPTIMIZATION_LEDGER.md`, this file

2. **Extensions of upstream files** — small conflict risk:
   - `tools/rad_tune.cpp` (--cold-vram guard)
   - Rebase rule: upstream changes win unless they delete the feature the
     extension guards; re-apply the extension on top, never the reverse.

3. **Kernel tuning patches** — the real conflict surface:
   - `libr4d/r4d_attn_paged_window.hip`, `r4d_gemm_iqr.hip`,
     `r4d_gemm_wa8_nt_m64.hip`, `r4d_moe_iqr.hip`, `r4d_common.h`,
     `r4d_selftest.cpp`
   - These are gfx1200/RDNA4 performance tunings (split-KV budgets, wide-k
     thresholds, zero-LDS fast paths). They are performance-only — never
     correctness — which means: **when in doubt during a conflict, take
     upstream**. A lost tuning costs tokens/sec; a mis-merged kernel costs
     correctness silently. Lost tunings can be re-derived with the ledger
     procedure in FORK_OPTIMIZATION_LEDGER.md.

## Rebase procedure (per upstream release tag)

```sh
git fetch origin
git checkout fork/rx9060xt-opt
git rebase origin/main
# conflicts: layer 1 never conflicts; layer 2 re-apply small; layer 3 prefer upstream
./build.sh && (cd build && ctest)          # full suite — 259 tests, gpu tests self-skip
bash scripts/rx9060xt-serve.sh check fleet  # real config validation
# then the live loop: start fleet, load qwen38, run the TUI doctor
git push github fork/rx9060xt-opt
```

Do not rebase onto unreleased upstream commits — wait for version tags
(2.9.0, 2.10.0). Rebasing onto a moving target means every upstream force-fix
becomes your problem; rebasing onto tags means each rebase is a discrete,
testable event.

## The non-obvious invariant

After any rebase, `rad-autotune` merge semantics and the doctor must agree:
run `rad-autotune <some.rad> --fleet-yaml deploy/rx9060xt/fleet.yaml --apply`
on a COPY of the fleet config and confirm hand-set keys survive. The merge
machinery is the fork's most important behavioral patch — it is what makes
the hand-tuned production config safe against re-clobbering.

## What never goes upstream

The deployment configs contain machine-specific paths and this GPU's tuning
cache. The kernel patches could go upstream in principle but are written for
a single-card RDNA4 target; upstreaming means generalizing behind runtime
detection, which is a separate project. Treat the fork as permanent, not as a
staging area — that is exactly why rebase discipline matters.

## Integration method reality (2.10.x, 2026-12-17)

The 2.10.0+2.10.1 integration was a MERGE (`git merge fb0b4a3c`), not the rebase
this document prescribes: 539 files of divergence would have replayed every fork
commit's conflicts individually. Going forward either method is fine, but pick per
scale: small upstream deltas -> rebase (linear history); release-sized deltas ->
merge (one conflict-resolution pass). The fork branch now carries a merge commit;
future rebases must use --rebase-merges or accept the flattening.

Merge verification state: fast tier 188/188 green (util_test is flaky under parallel
load — passes 3/3 isolated; not a merge issue). gpu tier: kbench + kbench_moe pass
(the merged gemm/moe dispatch validated on silicon). r4d_selftest DEFERRED — it is a
30+ minute marathon and upstream release-tests the kernel bodies anyway; run it as
an overnight soak when convenient, not as merge gate.

## The Empyrean rebrand (2026-12-18, staged)

The fork's public identity is Empyrean; "Radiance" remains upstream's project name and
the INTERNAL symbol space (rad_/r4d_ prefixes, rad-* tool names, the RADIANCE_ env-var
spelling inside dual-read shims) — that last deliberately, so upstream diffs stay
greppable and merges apply clean. The rebrand is operational surface only, staged so
every commit is independently safe:

- stage 1 (done): abi/rad_env.h dual-read shim — EMPYREAN_<name> wins, RADIANCE_<name>
  fallback — across all 83 literal getenv sites + 8 indirect helpers in core/libr4d/
  arch/tools. Inert until anyone sets an EMPYREAN_ variable: behavior with none set is
  byte-identical to before. rad_env("HOME") style suffixes for literals, rad_env_full()
  for runtime-constructed names (per-arch calib helpers). The engine diagnostics collect
  both prefixes. Tests: util_test rad_env_dual_read cases.
- stage 1 companion (done): forward-compat in operational tooling — serve script accepts
  either binary basename and dual-reads env/config paths, rad-memory has the python
  rad_env() twin, radtui accepts either exe basename (both sides of the rename are the
  serving fleet), radunload dual-reads its key vars.
- stage 2 (done): binary output rename radiance -> empyrean via CMake OUTPUT_NAME
  (target keeps the upstream name for merge-tracking). Production restarted onto it:
  /proc/pid/exe reads build/bin/empyrean, generation + memory verified live. Rollback
  binaries in /tmp (volatile): radiance-premerge-backup, radiance-preshim-backup.
- stage 2 companion note: system_fingerprint still reads "radiance-<version>" in API
  responses. That is an open VERSIONING-POLICY question, not an oversight: whether the fork
  versions as empyrean-<upstream>-forkN or independent semver is the operator's call, and
  until then the upstream spelling is the truthful one. Same question applies to the
  dashboard/TUI visual identity (stage 5, unstarted).
- stage 3 (done): paths migrated with symlink bridges: ~/.config/empyrean/fleet.env is
  canonical (radiance/fleet.env symlinks to it), ~/.local/share/empyrean and
  ~/.cache/empyrean are the real dirs with radiance symlinks beside them. Readers
  dual-path everywhere: rad-memory, radtui config.ts, radcore rust, serve script
  (STATE_DIR + API-key normalization). fleet.yaml carries canonical empyrean paths —
  validated and live-reloaded in production. The symlinks are PERMANENT backstop
  infrastructure: operator habits (source ~/.config/radiance/fleet.env) and any
  straggler reference keep working indefinitely. IO cost measured at zero (1 GB/s
  both paths — the NVMe's actual speed). Prefix-cache continuity holds because
  either spelling resolves to the same directory.
- stage 4 (done): empyrean-memory.service + empyrean-tui.service live and enabled;
  rad-memory/radtui-radiance disabled. The old unit FILES remain on disk inert —
  operator may delete them; left in place because config deletion is their call.
- stage 5 (done): visual identity — dashboard title/brand, TUI product strings,
  serve-script messages — plus the versioning decision: system_fingerprint is
  "empyrean-<upstream-version>" (empyrean-2.10.1 today), owned_by/admin engine
  identity empyrean. Discriminated throughout: upstream-ecosystem references
  (HF repo ids, .rad format names, StillDeadcode container notes) keep the
  radiance spelling because they describe upstream's world truthfully.
  Dashboard localStorage keys (radiance.theme etc.) deliberately unchanged —
  invisible user-state continuity beats cosmetic purity.
- explicitly NOT rebranded: internal C symbol prefixes, abi/ header names, the rad-*
  tool filenames in-tree (upstream merge surface), radiance-rad/ marker dirs on model
  drives (user data layout), upstream attribution (LICENSE/NOTICE stay verbatim).
