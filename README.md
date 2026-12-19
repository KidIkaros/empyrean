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

Prerequisites: an RDNA GPU with ROCm/HIP installed, a C++20 toolchain for the
engine build (the wizard drives it), node ≥ 20 for the operator surface.

```sh
git clone https://github.com/KidIkaros/empyrean.git
cd empyrean/tui && npm install
node src/index.ts init      # the wizard: hardware → engine → models → tuned fleet → first words
```

The wizard probes your GPU, builds or adopts the engine, scans your drives for
models you already have, converts and tunes them against your measured VRAM,
wires your harnesses, and ends with your GPU speaking in your terminal.

## understanding your fleet

The concepts the quickstart wires up — because "it works" and "you know why it
works" are the difference between using your models and fighting them.

### one process, many models

The fleet is one engine process serving many models on a single port (default
8098). You never run one server per model: the fleet loads a model into the GPU
on first touch, keeps it resident while you use it, and unloads it when idle or
on request. Models are declared in `fleet.yaml` — memory placement, KV cache
dtype, context length, aliases — and you query by alias:

```sh
source ~/.config/radiance/fleet.env   # the wizard wrote your key here
curl http://127.0.0.1:8098/v1/chat/completions \
  -H "Authorization: Bearer $RADIANCE_API_KEY" \
  -H 'Content-Type: application/json' \
  -d '{"model": "qwen4-disciplined", "messages": [{"role": "user", "content": "hello"}]}'
```

The first request cold-loads (seconds to a minute depending on disk); everything
after serves warm. Local tooling resolves the keyring key from `fleet.env` the
same way — the wizard wires it, you never paste it.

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
