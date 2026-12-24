<div align="center">

# empyrean

**Local AI inference for AMD GPUs — an engine, an operator surface, and a post-quantum mesh. One project.**

Built and measured on RDNA (gfx1200 in production; the engine's full RDNA scope lives with upstream).

</div>

---

You have an AMD card and the inference world keeps telling you to buy NVIDIA or
accept second-class support. Empyrean is the other answer: a C++20/HIP engine
tuned per-card against measured hardware truth, an onboarding wizard that walks
a bare machine to first inference chapter by chapter, and a mesh that ties your
machines into one fleet over keyed post-quantum tunnels, with the handshake state
surfaced as live telemetry in both the TUI and the dashboard.

> **status: private beta.** the repository opens publicly as onboarding hardens —
> this README is the public-face draft; the quickstart is the flow as it will run.
> the leaderboard and its data are public already.

![the wizard arc, recorded live — fresh config against real hardware](docs/assets/wizard.gif)

## quickstart

Prerequisites: an RDNA GPU with ROCm/HIP installed, a C++20 toolchain (CMake + Ninja),
Python 3, and Node.js ≥ 20.

```sh
git clone https://github.com/KidIkaros/empyrean.git
cd empyrean
./install.sh          # detects your gfx target, builds engine, installs CLI & systemd service
empyrean              # opens Empyrean Studio in your browser/app window
empyrean setup        # hardware tier, recommendations, and local harness wiring
empyrean doctor       # verifies GPU, IOMMU, swap, ports, and harness cache hygiene
```

Use `./install.sh --dry-run` to preview every step first, or `--skip-build` / `--no-service`
if you already built the engine or prefer running `engine/scripts/empyrean-serve.sh` manually.

> **New here?** Read the full **[Operator & Setup Guide (`docs/GUIDE.md`)](docs/GUIDE.md)** for Empyrean Studio walkthroughs, remote workstation pairing (LAN mDNS & Tailscale HTTPS), power-user sliders, Alpha Telemetry, CLI reference, and troubleshooting.

## empyrean studio

One unified, keyless web UI embedded directly inside the engine binary (served at `http://127.0.0.1:8098/`):

| Fleet Overview | Onboarding & Setup (`#/setup`) |
| :---: | :---: |
| ![Empyrean Studio Fleet Overview](docs/assets/screenshots/studio-fleet.png) | ![Empyrean Studio Onboarding & Setup](docs/assets/screenshots/studio-setup.png) |
| **Power-User Sliders & Alpha Telemetry (`#/settings`)** | **Chat Playground (`#/chat`)** |
| ![Empyrean Studio Power-User Sliders & Alpha Telemetry](docs/assets/screenshots/studio-settings.png) | ![Empyrean Studio Chat Playground](docs/assets/screenshots/studio-chat.png) |

### what's new
- **Onboarding & Setup (`#/setup` & `empyrean setup`)** — live GPU/CPU/RAM/disk monitor, hardware tiering, model & setting recommendations, 1-click harness auto-wiring (`Hermes`, `OMH`, `OpenCode`, `Aider`) with backups, remote workstation 1-liners, and a live GPU smoke test.
- **Power-User Tuning Sliders (`#/settings`)** — live Idle TTL, context window (`8K–256K`), GPU/host memory pools, prefix cache, concurrency, KV dtype (`bf16`/`i8`/`i6r`/`i4r`), speculative draft tokens, MoE expert pinning, sampling defaults, and reasoning effort. Validates via `--check`, hot-reloads atomically, and mirrors back to source `fleet.yaml`.
- **Local Alpha-Tester Telemetry (`#/settings` & `empyrean telemetry`)** — zero prompts, keys, or client IPs; tracks per-model P50/P95 decode `tok/s`, TTFT, peak context, draft acceptance, load times/failures, setting changes, and feedback notes with JSONL & weekly JSON export.
- **Upward Context Expansion (`empyrean tune --all`)** — live-verified **`qwen4-35b-a3b-disciplined-i4r` at 192K context (`196,608`, 100% KV backed, `91.7 tok/s` code)** on a single 16 GiB RX 9060 XT, plus upgraded context headroom across 5 other fleet models.
- **Dense `layer_offload` + DFlash2 fixes & Hermes v1.0.8 `/connect.sh`** — keeps interleaved DFlash2 drafter layers 100% VRAM-resident during dense offload, detects HTTPS schemes automatically (`.ts.net:8443` / `X-Forwarded-Proto`), and uses blank-line-safe YAML surgery to wire `custom:empyrean` without plugins.

## understanding your fleet

### one process, many models — keyless on trusted networks

The fleet is one engine process serving many models on a single port (default `8098`).
On loopback and your configured private subnets (`keyless-subnet`), no API key lockout gets
in your way. Models are declared in `~/.config/empyrean/fleet.yaml` (see
`engine/deploy/examples/fleet.example.yaml` for a clean starter template):

```sh
# Use the stable `active` role alias to reuse whichever model is already warm in VRAM:
curl http://127.0.0.1:8098/v1/chat/completions \
  -H 'Content-Type: application/json' \
  -d '{"model": "active", "messages": [{"role": "user", "content": "hello"}]}'
```

### role aliases (no accidental cold swaps)

Virtual pools let every harness target a role instead of a brittle quant filename:

- **`active`** — routes to whichever model is already resident in VRAM (never triggers a cold swap).
- **`flagship`** — prefers your strongest reasoning/coding model (e.g., 128K MoE or dense flagship).
- **`fast`** — quick daily / auxiliary model for lightweight tasks and context compression.

### pair another workstation on your LAN in one command

On any second machine on your LAN (no API keys, survives DHCP IP changes via `.local` mDNS):

```sh
curl -fsSL http://<host>.local:8098/connect.sh | bash
```

Or if the `empyrean` CLI is installed on the client:

```sh
empyrean connect http://<host>.local:8098 [--model active] [--local-aux]
```

Both discover live `/v1/models` context windows (`max_model_len`, `context_length`,
`context_window`), update Hermes/OMH configs without stripping comments, and clear stale
`context_length_cache.yaml` entries.

### add, convert, tune, and audit models

```sh
empyrean add <hf-org/repo-or-local-path>   # pre-flight physics → convert → measured auto-tune
empyrean tune <model-id>                   # measured hillclimb + smell test
empyrean audit <model-id>                  # supply-chain shield + garak vulnerability probes
```

### let your AI drive it

Empyrean ships a ready-to-paste prompt pack that teaches any coding/terminal AI agent
(Claude Code, Codex, Devin, Hermes, OpenCode, or a chat assistant) how to set up the rig,
onboard models, convert checkpoints to `.rad`, tune against measured hardware truth, and
operate the fleet without tripping over hardware physics or config footguns:

```sh
empyrean prompt                        # list the AI driver prompts
empyrean prompt install --live         # print one with a live hardware/fleet snapshot attached
```

The full pack also lives at **[`docs/AI-PROMPTS.md`](docs/AI-PROMPTS.md)** for copy-paste
into any tool, and agent-native skills ship in `.devin/skills/`.

By default `defaults.ttl: 0` keeps your active model warm until you explicitly unload it or
another model swaps in via `groups.gpu0-exclusive`. You can adjust Idle TTL and per-model
context windows live from **Empyrean Studio → Settings & Diagnostics**.

### memory physics: what fits together

Big models pin host memory, and on a 32 GB box two big residents often do not
fit together. This is physics, not a bug: the fleet refuses any load that would
break the host-memory floor with a clear error naming the numbers — no silent
OOM, no mysterious crash. The operator pattern is load-use-unload: query what
you need, let the idle TTL retire it, or `radunload` before gaming. Storage
speed decides cold-load time (NVMe ~16 s vs USB SSD ~70-85 s for a 38 GiB
container — the engine reads weights direct-I/O, so the page cache never
accelerates repeat loads) but warm serving speed is identical either way, so
big containers can live on cheap storage.

### the model supply chain: containers, recipes, conversion

Models serve from `.rad` containers, the engine's own format. `rad-convert`
builds them from GGUF / safetensors / HF checkpoints, driven by a `.recipe`
file that says how every weight tensor is quantized and placed — the recipe is
the reproducible truth of a model artifact, and the winning ones ship in
`engine/data/recipes` and on the leaderboard. The convert kit in the operator
surface drives this for you. Two things worth knowing:

- **Not every container is servable on every GPU.** Encodings must match what
  the card's kernel bands implement — trellis-encoded experts fail on gfx1200
  today (an upstream bug, not your mistake). The operator surface detects this
  before you waste time: unservable models sort to the bottom of the models
  list marked unsupported, with the remedy — reconvert from source — one
  keystroke away.
- **Drafting is free speed, exactly.** When a container carries a draft head
  (MTP / speculative decoding), the engine proposes tokens and verifies them
  against the full model — output is exactly what undrafted serving would
  produce, at up to 2x+ the speed on predictable text like code. The top
  leaderboard entry is a drafted model; its report shows the acceptance
  arithmetic.

### measuring honestly

`rad-autotune` proposes a fleet entry for any container from measured hardware
truth (real VRAM, worst-case KV) — estimation-free configuration. The numbers
you read anywhere in this project are wall-clock measurements through the live
serving API, methodology declared; treat any tok/s figure without a stated
workload as decoration. Cold pool, warm pool, drafted or not, and prompt
predictability all move the number — the leaderboard reports carry their
measurement conditions inside the JSON for exactly this reason.

## measured, not claimed

Real numbers from the community leaderboard. Every entry is a schema-validated
measurement report — workload, harness, correctness-gate evidence, and environment
travel inside the report itself; the seeds were measured on real agentic workloads
(see `methodology` in any report):

**RX 9060 XT tier** (gfx1200):

| model | decode tok/s | ctx / kv |
|---|---|---|
| qwen4-35b-a3b-disciplined-i4r (MTP-drafted) | **155.8** | 64k / i8 |
| qwen3.8-27b-iq3r-s-v4 | **80.4** | 64k / i4r |
| gemma4-e4b-w4a8 | **64.6** | 64k / i8 |
| qwen4-35b-a3b-iq6r-mtp | **49.8** | 64k / i8 |

The full board lives at **[empyrean-leaderboard](https://github.com/KidIkaros/empyrean-leaderboard)**.
The board is per hardware tier — numbers never compete across card classes —
and every entry so far sits in the RX 9060 XT tier: the other tiers await their
first measurement. When yours beats the standing best in your tier (or opens a
tier no one has measured), the wizard offers to contribute it, json inspected
before anything leaves.

## the shape of the system

![architecture](docs/assets/architecture.svg)

- **`engine/`** — the inference engine (fork of upstream
  [radiance](https://codeberg.org/StillDeadcode/radiance)): one process, one port,
  OpenAI/Anthropic/vLLM APIs, `.so` plugin architectures, embedded operator dashboard
- **`tui/`** — the operator surface: control-center TUI, the onboarding wizard,
  and `empyrean-mesh` — LAN presence beacons and keyed post-quantum tunnels on
  [vallum-protocol](https://github.com/KidIkaros/vallum-protocol) suite `0x0007`

## what makes it different

**Autotune against truth.** The tuning harness measures your card's real VRAM,
provisions KV for worst-case full sessions, and writes a fleet config calibrated
to what your hardware actually is — never a template guess.

**Post-quantum by default.** Mesh tunnels negotiate keyed post-quantum suites;
tunnel state is live telemetry in both surfaces. Pin continuity is the identity —
never a CA, never a cloud account.

**Privacy by construction.** The engine API strips filesystem paths from every
surface. Leaderboard submissions pass a privacy scan that rejects paths,
usernames, and network addresses — measurement, never identity.

## status

Personal infrastructure the author runs in daily production — a dogfooding
statement, not a reliability guarantee. The engine fork tracks upstream radiance;
the operator surface and mesh are empyrean-native.

## license

Engine: see `engine/` (upstream radiance lineage). Operator surface: MIT.
