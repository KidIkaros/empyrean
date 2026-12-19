# empyrean

Local AI inference infrastructure for AMD GPUs — one project, two halves.

Empyrean is the operator product for running language-model inference on AMD
hardware without apology: a C++20/HIP engine built for RDNA cards, and the
operator surface that makes a machine running it feel like a product rather
than a science project — onboarding wizard, terminal UI, web dashboard, and
a post-quantum mesh tying machines together.

## Layout

- **`engine/`** — the inference engine (a fork of upstream
  [radiance](https://codeberg.org/StillDeadcode/radiance) with the RX 9060 XT
  fleet work), plus the embedded operator dashboard under `engine/dashboard/`.
  C++20/HIP, one process, one port, OpenAI/Anthropic/vLLM-compatible API.
- **`tui/`** — the operator surface: `empyrean-tui` (terminal UI),
  `empyrean-tui init` (the onboarding wizard — hardware probe, model scanning,
  conversion and autotune, fleet adoption, harness wiring, first-inference
  ceremony), and `radcore/` (`empyrean-mesh`, the post-quantum tunnel and
  LAN-presence daemon built on
  [vallum-protocol](https://github.com/KidIkaros/vallum-protocol)).

## The shape of the system

The engine serves. The operator surface probes, converts, tunes, adopts,
wires, and watches. The mesh makes two machines one fleet — presence beacons
on the LAN, keyed by pin continuity, with post-quantum attestation visible in
both the TUI and the dashboard as it happens.

Cryptographic transport comes from vallum-protocol (suite `0x0007`), which is
a separate project consumed as a git dependency — it also feeds the vallum
VPN product and is not part of this repo.

## History

Consolidated 2026-12-18 from `radiance-rx9060xt` (engine fork) and
`empyrean-tui` (formerly `radtui`) — both histories are intact: the engine
arrived by subtree merge (upstream syncs remain possible via
`git subtree pull`), the operator surface moved under `tui/` in one
restructure commit. The old repos are archived mirrors of the scattered era.
