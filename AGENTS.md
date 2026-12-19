# empyrean — umbrella agent notes

One project, two subtrees. Each subtree's own AGENTS.md carries its deep
operational truth — read it before working there:

- `engine/AGENTS.md` — hardware truths, keyring, serve-script operations,
  memory/posture decisions, dashboard embed machinery, privacy posture.
- `tui/AGENTS.md` — test isolation rules (fleet-killer class), architecture
  invariants, telemetry auth, mutation/metrics tooling, mesh operations.

## Monorepo mechanics (do not re-derive)

- The engine arrived by `git subtree add --prefix=engine` — its history is
  intact but individual engine commits predate the move and show root-level
  paths in `git log`. Upstream sync: `git subtree pull --prefix=engine
  https://codeberg.org/StillDeadcode/radiance.git main` — never plain-merge
  upstream into this repo or the subtree split breaks.
- The operator surface moved under `tui/` in one restructure commit; its
  earlier history shows root paths for the same reason.
- Each subtree is internally self-contained: builds, tests, and tooling run
  from inside the subtree directory exactly as they did standalone.
- vallum-protocol stays a git dependency of tui/radcore — it feeds two
  products and is deliberately not vendored here.

## Verify (umbrella level)

- `cd tui && npm test` — the operator surface suite (never against real fleet)
- `cd engine/dashboard && npx vitest run` — dashboard suite
- `cd engine && ctest --preset fast` — engine inner loop (read engine/AGENTS.md
  before ANY ctest: GPU-torture tiers are session-killers on gfx1200)
