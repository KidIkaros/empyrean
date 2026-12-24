---
name: empyrean-driver
description: Drive Empyrean end to end — set up AMD ROCm workstations, diagnose hardware/ROCm/IOMMU/memlock posture, discover and onboard models, convert Hugging Face or GGUF checkpoints to .rad containers, autotune and hill-climb fleet configs, and operate or troubleshoot the live fleet. Use when the user asks to set up, install, add, convert, tune, audit, or operate Empyrean or its models.
---

# Empyrean Driver Skill

Drive Empyrean through its real CLI (`empyrean`), engine tools (`rad-convert`, `rad-info`, `rad-autotune`, `rad-tune`), scripts (`rad-prep`, `rad-hillclimb`, `rad-audit`, `rad-roster`), and Fleet HTTP API (`http://127.0.0.1:8098`).

## 1. Ground Yourself First (Read-Only)

Before changing configs, downloading models, or loading weights, inspect actual state:

```sh
empyrean status --json                        # fleet state, residents, VRAM, URLs
empyrean doctor --json                        # GPU/ROCm, /dev/kfd, IOMMU, memlock, swap, ports
empyrean models                               # local .rad containers & convertible checkpoints
curl -s http://127.0.0.1:8098/admin/fleet     # per-model state, pinned, errors, placement
```

## 2. Non-Negotiable Safety Rules

1. **Never YAML round-trip `fleet.yaml`** (`yaml.safe_load`/`dump` strips comments and turns `prefill-room-gate: on` into `true`, which fails validation). Use targeted text surgery, `rad-autotune --apply`, or `POST /admin/settings`.
2. **Always validate before reload/restart**: `./engine/build/bin/empyrean --check --config <fleet.yaml>` or `POST /admin/reload/check`.
3. **One control plane**: Fleet API `:8098` + `empyrean-fleet.service` (systemd). Never start a competing server on `:8098` and never reactivate retired API keys on a keyless deployment.
4. **Desktop safety on gfx1200 / RDNA4**: Multi-cycle GPU load/unload loops (`empyrean tune` / `rad-hillclimb`) and GPU-torture test tiers (`ctest --preset full`) carry compute-queue reset risk on pre-7.3 kernels. Confirm with the user before running multi-cycle GPU benchmarks while the desktop is in active use. For engine tests use `ctest --preset fast`.
5. **Downloads vs GPU jobs**: Always set `HF_HUB_DISABLE_XET=1` for Hugging Face pulls and never run large HF downloads concurrently with heavy GPU loads (HF CLI leaks multi-GB host RAM).
6. **Check `E`-lines first in logs**: Fatal errors print *before* the long startup report. Run `grep -E '^E |^W\[' /tmp/rx9060xt-radiance.log` instead of relying on `tail`.
7. **Short programmatic probes**: Pass `"reasoning_effort": "none"` on reasoning models so thinking tokens do not exhaust a small `max_tokens`.

## 3. Workflows

### A. Setup & Rig Readiness
1. Preview install with `./install.sh --dry-run`; run `./install.sh` (or `--skip-build` / `--no-service`).
2. Audit with `empyrean doctor --json` and `empyrean setup --json`. Check `/opt/rocm`, `/dev/kfd`, `render`/`video` groups, ReBAR, `iommu=pt` / `intel_iommu=pt` (10–21% prefill win on host-pooled MoEs), `ulimit -l` (memlock unlimited), and swap/zswap.
3. Apply recommended defaults with `empyrean setup --apply`.
4. Preview harness wiring with `empyrean setup --wire --dry-run`, then apply with `empyrean setup --wire` (backs up configs and clears stale `context_length_cache.yaml`).
5. Pair remote machines via `curl -fsSL http://<host>.local:8098/connect.sh | bash -s -- --model active` or `empyrean connect <url> --model active`.
6. Prove end-to-end health with `empyrean test`.

### B. Discover & Onboard a Model
1. Score fit and search: `empyrean fit --json`, `empyrean search "<query>"`, or `python3 engine/scripts/rad-prep --search <terms>`.
2. Always pre-flight before downloading: `empyrean add "<target>" --plan-only --json`. Report placement mode (`all_vram`, `expert_tiered`, or `layer_offload`), disk/RAM needs, cold-load storage note (`O_DIRECT`), and supply-chain checks.
3. Execute:
   - Active desktop (safe first pass): `HF_HUB_DISABLE_XET=1 empyrean add "<target>" --no-tune`
   - Full measured hill-climb (with user confirmation): `HF_HUB_DISABLE_XET=1 empyrean add "<target>"`
4. Validate `fleet.yaml` with `--check`, reload via `empyrean fleet reload`, and run a smoke completion + optional `empyrean audit <id> --pack quick`.

### C. Convert Checkpoints to `.rad`
1. List stock recipes and quantisers:
   - `empyrean convert --list-recipes`
   - `empyrean convert --list-quantizers`
   - `./engine/build/bin/rad-info --plugins`
2. Read the matching recipe header in `engine/data/recipes/` before invoking `rad-convert` — headers carry exact `--set`, `--draft-model`, and calibration requirements.
3. Pre-checks & conversion traps:
   - Verify `.safetensors` byte integrity (`8 + header_len + max_end == file_size`).
   - If a checkpoint ships `fp16` where the recipe requires `bf16` (e.g. LFM-3 distills), transcode `fp16 -> bf16` first.
   - Pass `--max-seqs <N>` and `--kv-cache-dtype <dtype>` matching target serving shapes so declare verifies only needed kernels.
   - Pass `--chat-template <file>` if the checkpoint omits one.
   - **GGUF norms**: `f32`-passthrough norms stay GGUF-verbatim (do NOT subtract 1.0; zero-centered applies to `bf16` storage only).
   - **Drafters**: `--draft-model <dir>` for separate DFlash2 repos; `--reuse <base.rad> --in-place [--replace]` for appending/replacing tensors or MTP heads (`rad-info --unreferenced` shows reclaimable holes).
   - **Calibrated GPTQ/IQR**: capture Hessians ONLY from a `bf16`/absmax bootstrap container (never int8-serving), wire both YAML `calib-*` keys and `RADIANCE_CALIB_*` env vars, slice `calib-layers: "A:B"` for RAM (`~530–750 MB/layer`), verify non-zero gram diagonals, and put `calib_st2gram.py` output (~2× inflation) on a large disk.
4. Verify the output with `rad-info <out.rad>`, `rad-info --meta`, `rad-info --recipe`, and a live serve test.

### D. Tune & Hill-Climb
1. Inspect baseline: `empyrean tune <id> --fast --json` (`rad-autotune`) and `empyrean tune --all --dry-run` (0 GPU cycles).
2. Quick apply: `rad-autotune <model.rad> --profile agent|fast|max-ctx --fleet-yaml <fleet.yaml> --apply` (merges by default; preserves hand-set keys). Or adjust live via `POST /admin/settings`.
3. Full measured hill-climb (confirm with user first on active desktop):
   - `empyrean tune <id>` (or `python3 engine/scripts/rad-hillclimb --model <rad> --model-name <id> --memory-cap-gib 20 --apply --unload-fleet --run-rad-tune --reload-fleet` for host-pooled MoEs).
   - Keep the long-context needle test enabled unless explicitly asked to skip.
4. Respect arch limits (e.g. `inkling2` supports only `bf16`/`i8` KV; `--spec-ngram` is refused on containers declaring a draft head; `prefix-cache-save` requires `prefix-cache-mib`).

### E. Operate & Troubleshoot
- **Deliberate model switch**: `POST /admin/models/<canonical-id>/choose` (never call `choose` on virtual IDs like `active`).
- **No-swap inference**: target `"model": "active"`.
- **`503 pinned_conflict`**: resident in exclusive group is pinned; model stays `cold`. Switch via `choose` or query `active`.
- **`503 insufficient_memory`**: host floor protected the box; unload a resident or free desktop RAM.
- **`400 context_length_exceeded`**: inspect structured `n_prompt_tokens` and `n_ctx` (true per-sequence KV capacity) and compact below `n_ctx`.
- **Cold-load wait**: streaming requests emit `: loading model <id> (reading weights X of Y)` SSE keepalives.
- **High VRAM with 0 residents**: check `orphaned_device_bytes` in `GET /admin/fleet`; resolve with `empyrean restart`.

## 4. User-Facing Prompt Pack

When the user wants a ready-to-paste prompt for another AI tool, point them to `docs/AI-PROMPTS.md` or run:

```sh
empyrean prompt [driver|setup|install|convert|tune|operate|all] [--live] [--json]
```
