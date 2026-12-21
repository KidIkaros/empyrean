# empyrean — umbrella agent notes

One project, two subtrees. Each subtree's own AGENTS.md carries its deep
operational truth — read it before working there:

- `engine/AGENTS.md` — hardware truths, keyring, serve-script operations,
  memory/posture decisions, dashboard embed machinery, privacy posture.
- `tui/AGENTS.md` — test isolation rules (fleet-killer class), architecture
  invariants, telemetry auth, mutation/metrics tooling, mesh operations.

## The one-plane law (2026-12-20, operator adjudication — do not regress)

"having the tui and web ui be two seperate plains has been the most confusing
experience" — the operator's complaint, and the remedy they approved: the web
dashboard is THE control plane; every other surface is shaped around it.

- **The fleet API is the only control authority.** The dashboard is embedded in
  the engine process itself, reachable from every machine including the phone —
  the strict-superset plane, served by the same process that owns the state, so
  it cannot drift from engine truth. It owns the full control vocabulary
  (choose/park/unload/pin/load) and the keyring surface.
- **The TUI is the workshop, not a control plane.** Download/convert/fit/autotune/
  mesh/onboarding — asset-pipeline and machine-setup work — plus fleet observability.
  Model control was stripped (2eec1344), then choose alone was restored by operator
  reversal the same day (see the superseded bullet below — it is the adjudicated
  truth): the TUI fires ONLY the one-shot choose verb, never load/unload/park/pin.
  Two deliberate exceptions: process supervision (fleet
  start/stop is machine-ops, not model control — [x] and cold-fleet Enter stay),
  and the keyring surface — the root-of-trust recovery path for when browser
  storage is lost or a rotation strands the operator (95.1% mutation kill;
  deleting it buys zero clarity and destroys the best-tested surface).
- **The TUI teaches rather than controls — SUPERSEDED 2026-12-20 (operator reversal,
  same day).** The operator dogfooded the copy-command design and ruled it a runaround:
  "how about some actual interface buttons instead of cheap ass keyboard keys?" The
  copy-teach gesture is dead. Enter/click Choose on a cold fleet-native row now fires
  the exact one-shot stateless choose verb the dashboard button and the CLI fire —
  which the law always blessed as NOT-a-plane — so there is still one authority and
  zero divergence, but the gesture does the thing instead of teaching an errand.
  Fleet-down activation chains the choose automatically once systemd brings the unit
  up. The CLI command stays visible in the detail panel as passive teaching. The rest
  of the law stands untouched: the dashboard is the strict-superset plane, the TUI
  holds no fleet state, and unload/park/pin gestures still live in the dashboard
  alone. Hermes is the choose-follower: interactive main-turn requests fire the
  atomic choose; background and auxiliary traffic never does.
- **The naming law:** `Display Name · canonical-id` — display name primary, the
  canonical id always beside it, the same arrangement on every surface, nothing
  invented anywhere. The fleet API serves metadata.display_name (7cd3a9dc) and
  every plane renders it; the TUI's humanizeModelTitle invention is dead (it had
  turned inkling-2-mini-iq4r-v4 into "Inkling Mini", dropping even the version).
- **The incident that proves the law:** 2026-12-19 17:55 — operator restart raced
  systemd's silent auto-retry while the VRAM gate reported spurious failure; two
  control authorities with no mutual awareness killed a healthy generation 2s
  after Ready. The gate now polls through a dying generation's driver-side release
  lag (706f1fd0) instead of hard-refusing.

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
