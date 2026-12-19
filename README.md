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

## measured, not claimed

Real numbers from the community leaderboard. Every entry is a schema-validated
measurement report — workload, harness, correctness-gate evidence, and environment
travel inside the report itself; the seeds were measured on real agentic workloads
(see `methodology` in any report):

| gpu | model | decode tok/s | ctx / kv |
|---|---|---|---|
| RX 9060 XT (gfx1200) | qwen3.8-27b-iq3r-s-v4 | **80.4** | 64k / i4r |
| RX 9060 XT (gfx1200) | gemma4-e4b-w4a8 | **64.6** | 64k / i8 |
| RX 9060 XT (gfx1200) | qwen4-35b-a3b-iq6r-mtp | **49.8** | 64k / i8 |

The full board lives at **[empyrean-leaderboard](https://github.com/KidIkaros/empyrean-leaderboard)**.
Every entry so far is gfx1200 — the other architectures await their first
measurement, and when yours beats the standing best (or lands a key the board
has never seen), the wizard offers to contribute it, json inspected before anything leaves.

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
