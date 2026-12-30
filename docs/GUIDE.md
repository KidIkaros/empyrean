# Empyrean Operator & Setup Guide

Welcome to **Empyrean** — local AI inference for AMD GPUs with one unified engine, one operator web UI (**Empyrean Studio**), one CLI (`empyrean`), and built-in local-only alpha telemetry.

> All network endpoints are **keyless on your trusted local networks** (loopback, LAN, and Tailscale subnets configured in `server.keyless-subnet`). No API-key lockouts stand between you and your own GPU.

---

## 1. Quickstart & Fresh Install

### Prerequisites
- Linux workstation with an AMD RDNA GPU and ROCm/HIP installed (`/dev/kfd` visible)
- C++20 toolchain (`cmake`, `ninja-build`, `gcc`/`clang`)
- Python 3
- Node.js ≥ 20

### Install & launch
```bash
git clone https://github.com/KidIkaros/empyrean.git
cd empyrean
./install.sh          # detects GPU gfx target, builds engine, installs CLI & systemd service
empyrean init         # guided onboarding wizard (chapters; resumable with --resume)
empyrean              # opens Empyrean Studio in your browser/app window
empyrean doctor       # checks GPU, ROCm, IOMMU, swap, ports, and harness cache hygiene
```

Use `./install.sh --dry-run` to preview actions first, or `--skip-build` / `--no-service` if you already built the engine or manage the process yourself via `engine/scripts/empyrean-serve.sh`.

---

## 2. Empyrean Studio Tour

Open `http://127.0.0.1:8098/` (or run `empyrean`).

### Fleet Overview (`#/`)
Shows every configured model, live residency state (`cold`, `loading`, `resident`, `failed`), GPU memory pressure, thermals, power, and quick load/unload controls. Nothing wastes VRAM until you ask for it (`defaults.preload: false`).

![Empyrean Studio Fleet Overview](assets/screenshots/studio-fleet.png)

### Onboarding & Setup (`#/setup`)
Your single-screen setup and health hub, also available in the terminal via `empyrean setup` or the chaptered onboarding wizard `empyrean init`:

1. **Hardware & Live Monitor** — live GPU model/arch/VRAM/thermals/clocks, CPU threads, RAM/swap, free disk, `/dev/kfd`, and ROCm readiness, plus an automatic hardware tier badge (`Entry 8–12 GiB` / `Sweet Spot 16 GiB` / `Enthusiast 24–32 GiB` / `Workstation 48+ GiB`).
2. **Recommendations (Settings & Models)** — recommends `defaults.ttl: 0` (Never auto-unload), KV cache dtype, target context window, and tier-matched starter models. One click applies recommended defaults and mirrors them back to your source `fleet.yaml`.
3. **Local Harnesses & Remote Workstations** — auto-detects installed agent harnesses (`Hermes Agent`, `Oh My Hermes (OMH)`, `OpenCode`, `Aider`, `Claude Code`, `Codex CLI`, `Continue.dev`), previews changes safely (`dry_run`), creates one-time `.bak-empyrean-setup` backups, clears stale context-length caches, and gives copyable 1-liners for second workstations.
4. **Live GPU Smoke Test** — runs a real inference prompt against your GPU and marks setup complete.

![Empyrean Studio Onboarding & Setup](assets/screenshots/studio-setup.png)

### Power-User Controls & Alpha Telemetry (`#/settings`)
Tune your fleet live without restarting the server:

- **Idle Auto-Unload TTL:** Preset buttons (`Never (0)`, `15m`, `30m`, `1h`, `4h`) plus a `0..240m` slider. Leave at `Never (0)` so your model never unloads while you step away.
- **Per-Model Tuning Sliders:**
  - *Context, Memory & Cache:* `max-model-len` (`8K–256K`), `gpu-memory-mib` (`0 = Auto`..`16 GiB`), `host-pool-mib` (`0..24 GiB`), `prefix-cache-mib` (`0..8 GiB`), `max-num-seqs` (`1..8`), and `kv-cache-dtype` (`bf16`/`i8`/`i6r`/`i4r`).
  - *Speculation, MoE & Sampling Defaults:* `num-speculative-tokens` (`-1 = Auto`..`15`), `expert-pin-top` (`0%–100%`), `temp` (`0.00–2.00`), `top-p` (`0.05–1.00`), `top-k` (`0 = Auto`..`128`), and `reasoning-effort` (`Auto`/`Low`/`Med`/`High`/`XHigh`).
  - Every change validates via `--check`, hot-reloads atomically (restoring the previous file if rejected), and mirrors back to source `fleet.yaml` (`EMPYREAN_FLEET_SOURCE`) so slider changes survive restarts.
- **Alpha Telemetry (Tester #1):**
  - **100% local-only** JSONL at `~/.cache/empyrean/rx9060xt/telemetry/alpha-events.jsonl` (auto-rotates at `25 MiB`, keeps 4 archives).
  - **Privacy guarantee:** never records prompt text, completions, system prompts, API keys, or client IPs — only numeric timings, token counts, hardware/memory counters, lifecycle events, setting deltas, and explicit feedback notes you log.
  - Per-model table tracks `Reqs`, `Avg / P95 tok/s`, `Avg TTFT`, `Peak Ctx`, `Draft Accept`, and `Loads / Fails`.
  - One-click **Export JSONL**, **Weekly Report JSON**, **Copy Digest**, and 2-click **Clear Data**.

![Empyrean Studio Power-User Sliders & Alpha Telemetry](assets/screenshots/studio-settings.png)

### Chat Playground (`#/chat`)
Stream directly against any fleet model with live TTFT / `tok/s` readouts, thinking-block folding, sampling controls, and copyable Hermes/`curl` snippets.

![Empyrean Studio Chat Playground](assets/screenshots/studio-chat.png)

---

## 3. Connecting Harnesses & Remote Workstations

### Local machine (1 click or 1 command)
From **Studio → Setup (`#/setup`)**, check your detected harnesses (`Hermes Agent`, `OMH`, `OpenCode`, `Aider`), click **Preview Changes (Dry-Run)**, then **Wire Selected Harnesses**.

Or from the terminal:
```bash
empyrean setup --wire --dry-run   # preview without modifying files
empyrean setup --wire             # apply with automatic .bak-empyrean-setup backups
```

### Second workstation on your LAN (DHCP-proof via mDNS)
First make sure port `8098/tcp` is allowed through your firewall on the GPU server:
```bash
sudo ufw allow from 192.168.1.0/24 to any port 8098 proto tcp
sudo ufw allow from 100.64.0.0/10 to any port 8098 proto tcp
```

Then on the second workstation run:
```bash
curl -fsSL http://<server-hostname>.local:8098/connect.sh | bash -s -- --model <model-id>
```

### Second workstation anywhere over Tailscale (HTTPS)
If you expose Empyrean via `tailscale serve` (e.g. `https://<node>.ts.net:8443 → http://127.0.0.1:8098`):
```bash
curl -fsSL https://<node>.ts.net:8443/connect.sh | bash -s -- --model <model-id>
```

What `/connect.sh` does (verified end-to-end against Hermes Agent v1.0.8):
1. Detects `http://` vs `https://` automatically (`X-Forwarded-Proto`, `:443`, `:8443`, `.ts.net`).
2. Queries live `/v1/models` and collects every model's exact context window (`max_model_len` / `context_length`).
3. Uses blank-line-safe, comment-preserving YAML surgery to write `providers.empyrean` and `model.provider: custom:empyrean` (no plugin required!) in `~/.hermes/config.yaml` and `~/.hermes/profiles/omh-tui/config.yaml`.
4. Strips stale `:8098` / `:8443` entries from `context_length_cache.yaml` so Hermes immediately discovers updated context lengths (e.g., `196608` on `qwen4-35b-a3b-disciplined-i4r`).

### Canonical model ids

The fleet publishes canonical model ids only — no role aliases. Omit `--model` to
wire the first model the server lists, or pass the exact id from `curl /v1/models`.

---

## 4. Tuning, Context Expansion & Memory Physics

### Adding, tuning, and auditing models
```bash
empyrean add <hf-org/repo-or-path>        # pre-flight physics → convert → measured tune
empyrean tune <model-id>                  # single-model hillclimb + smell test
empyrean tune --all --dry-run             # audit every fleet model (incl. ctx-expand ladder)
empyrean tune --all                       # batch-retune all fleet models
empyrean audit <model-id>                 # safety & supply-chain probe pack
empyrean convert --list-recipes           # browse stock quantization recipes
empyrean convert <input> -o <out.rad>     # direct rad-convert access for manual conversions
```

### Driving Empyrean with an AI agent

Paste-ready prompts for Claude Code / Codex / Devin / Hermes / OpenCode / Cursor live in
**[`docs/AI-PROMPTS.md`](AI-PROMPTS.md)** — setup & rig readiness, model onboarding,
`.rad` conversion (recipes, calibration, drafters), tuning & hill-climb, and fleet
operations. From a terminal, print any of them (optionally with a live hardware/fleet
snapshot attached, never any secrets):

```bash
empyrean prompt                         # list topics: driver setup install convert tune operate
empyrean prompt convert --live          # print the conversion prompt + live machine context
```

### Placement modes & hardware physics
- **`all_vram`** — fastest; entire model + KV live on the GPU.
- **`expert_tiered`** (sparse MoE) — pins attention + top active experts in VRAM and streams cold experts from pinned host RAM. Example on RX 9060 XT (16 GiB): `qwen4-35b-a3b-disciplined-i4r` runs at **192K context (`196,608`, 100% KV backed)** and **91.7 tok/s** code decode.
- **`layer_offload`** (oversized dense models) — Empyrean's planner keeps interleaved speculative drafter layers (like **DFlash2**) 100% VRAM-resident and spills sequential trunk layers through a minimal staging ring. Note the physics: if `6+ GiB` of dense weights stream over PCIe Gen4 x16 every step, decode is bandwidth-bound (~`6–14 tok/s` with DFlash2 on a `22.4 GiB` 30B IQ4R model on a 16 GiB card).

---

## 5. CLI Command Reference

| Command | Purpose |
|---|---|
| `empyrean` | Open Empyrean Studio web UI |
| `empyrean start \| stop \| restart` | Manage the `empyrean-fleet` systemd service |
| `empyrean status [--json]` | Live residents, VRAM, URLs, and fleet summary |
| `empyrean doctor [--json]` | Diagnose GPU, ROCm, IOMMU, swap, ports, and caches |
| `empyrean init [--resume] [--yes]` | Guided onboarding wizard (resumable; `--yes` non-interactive) |
| `empyrean setup [--json] [--wire] [--apply] [--dry-run]` | Hardware tier, recommendations, harness auto-wiring |
| `empyrean telemetry [report\|on\|off\|note\|export\|clear]` | Inspect, annotate, export, or toggle alpha telemetry |
| `empyrean connect <url> [--model <id>] [--local-aux]` | Pair local Hermes/OMH to any Empyrean endpoint |
| `empyrean models \| load <id> \| unload <id>` | Scan drives and manage resident models |
| `empyrean add <repo\|path> [--plan-only]` | Pre-flight, download/convert, and auto-tune |
| `empyrean tune <id>` / `empyrean tune --all [--dry-run]` | Measured tuning and upward `ctx-expand` |
| `empyrean audit <id>` | Agent safety & prompt-injection audit |
| `empyrean url` | Print OpenAI `/v1`, Anthropic, LAN, and Tailscale URLs |
| `empyrean logs [-f]` | Tail fleet logs |

---

## 6. Troubleshooting

| Symptom | Fix |
|---|---|
| Remote workstation times out on `:8098` | Check your server IP (`ip -br addr`) or use `<host>.local`; allow `8098/tcp` in `ufw` for LAN/Tailscale subnets. |
| Hermes shows old context length (e.g. `65536` instead of `196608`) | Re-run `/connect.sh` or `empyrean connect <url>` — it clears stale entries from `~/.hermes/context_length_cache.yaml`. |
| Model refuses to load citing host-memory floor | Close heavy desktop apps or unload the current model first; the fleet protects your system from kernel OOM kills. |
| Oversized dense model decodes slowly (~`6–14 tok/s`) | Expected when dense trunk layers spill over PCIe. Use a tighter quant that fits inside VRAM (or a sparse MoE like `qwen4-35b-a3b-disciplined-i4r`). |
| `empyrean-fleet` reports stale `fleet.yaml` changes | Use **Studio → Settings** or `systemctl --user restart empyrean-fleet.service` (Studio mirrors edits back to `EMPYREAN_FLEET_SOURCE` automatically). |
