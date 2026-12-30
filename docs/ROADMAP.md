# Empyrean improvement roadmap

Recorded 2026-12-29 from a repo-wide audit. This file is the reference for the
current improvement work. Update the checkboxes as items land.

Audit scope: root docs, `install.sh`, CI, TUI source/help, dashboard pages/libs/tests,
and engine fleet/setup/history/server code. Engine and dashboard tests were not run in
the audit pass; the TUI suite passed 288/288.

## Findings, in priority order

### P0 — broken real flows

- **Stale role aliases in engine and dashboard code.** `active` had been removed as an
  operator-facing role alias, but `engine/core/fleet/setup.cpp` still defaulted harness
  wiring to `"active"` and emitted `--model active` in remote commands. The dashboard
  Setup picker and Network snippets did the same. A fresh fleet has no such pool, so
  harnesses were wired to a model id that does not exist.
- **Installer did not build the engine tools.** `install.sh` built only the `radiance`
  target. `rad-convert`, `rad-tune`, `rad-autotune`, and `rad-info` are separate targets
  that TUI doctor/convert/tune flows expect.
- **CI did not run in the monorepo.** Workflows lived in `engine/.github/workflows` and
  `tui/.github/workflows`; the root has no `.github/workflows`, so GitHub Actions never
  ran either suite. Dashboard lint/tests and `install.sh` shellcheck were uncovered.

### P1 — onboarding, docs, contracts

- **Onboarding wizard is invisible.** `empyrean init` exists but is absent from
  `empyrean --help`, `README.md`, and `docs/GUIDE.md`. After install the service starts
  with the placeholder `REPLACE-ME.rad` model, which is a confusing first screen.
- **Docs and agent notes conflict.** Keyring "retired" vs "active surface"; aliases
  deprecated vs stale code examples. Put current truth first and archive superseded text.
- **Installer polish.** Lockfiles exist, but `install.sh` uses `npm install` instead of
  `npm ci`. The CLI wrapper hardcodes the repo's absolute path. No update/uninstall path.

### P2 — performance and optimization

- **History sampler cost.** While a dashboard page is watched, `Fleet::history_loop()`
  samples at 5 Hz. Each sample calls `Fleet::status()`, parses JSON from `describe(n)`
  per model, reads/parses `tunnel-sessions.json` from disk, probes idle cards, and takes
  the front lock 5 times a second. Cache the tunnel book by mtime; return structured data
  instead of parse + dump; probe idle cards at most 1 Hz; snapshot under lock and format
  outside it. Measure before/after.
- **History ring keeps an hour at 5 Hz.** `kRows = 18,000` rows per series per model.
  Keep 5 Hz only for recent minutes and downsample older rows to 1 Hz. Measure RAM.
- **Dashboard polling is fixed-rate.** `store.ts` polls `/history` every 200 ms while
  visible, even when idle. Setup/settings/logs/hub poll without error backoff. Add
  adaptive cadence, backoff on error, and a stale indicator.
- **Build footprint.** `engine/build` is ~17 GB and binaries are ~370 MB unstripped
  RelWithDebInfo. Add a release strip step and an installer disk-space check.

### P3 — UX, usability, accessibility

- **Accessibility is partial.** About 25 `aria-label` uses, chart labels, and live status
  regions exist. Add an automated audit and keyboard pass for dialogs, tabs, icon
  buttons, focus order, and color-only state.
- **Dashboard tests are library-only.** Thirteen test files cover `lib/` helpers; pages
  and components have no interaction tests.
- **TUI complexity hotspots.** `renderModelsView` (~CC 158), `runDoctorChecks` (~CC 130),
  `system.ts` (4,096 lines), `cli.ts` (2,272 lines). Continue decomposition.
- **TUI type checking is soft.** No `tsconfig.json`; typecheck runs with `strict false`.
- **TUI startup drops input.** Keys sent before ~3 s of init are dropped.
- **Mobile.** Responsive classes are widespread; fixed 200 ms polling hurts battery.

### P4 — reliability and maintainability

- **Wire contract drift.** Add a failing test when `/admin/fleet`, `/history`, or `/stats`
  drops or renames a field declared in `engine/dashboard/src/lib/api.ts`.
- **Regression pins for alias wiring.** Cover wiring with no alias pools.

---

## Roadmap

### Phase 0 — fix broken flows (done 2026-12-29)

- [x] Engine setup: default to the first installed model; refuse an unserved id with the
      valid model list; drop `--model active` from remote commands.
- [x] Dashboard setup: pick from real installed models only; smoke test uses the first
      installed model; Network snippet uses a canonical-id placeholder.
- [x] TUI `setup --wire`: resolve the model from `/v1/models`; fail with a clear message
      when none exist.
- [x] `install.sh`: build `radiance rad-convert rad-tune rad-autotune rad-info`; use
      `npm ci`.
- [x] Root `.github/workflows/ci.yml`: TUI typecheck/test, dashboard lint/test/build,
      engine host build/test + hillclimb selftest, shellcheck on installer and scripts.
      Also fixed the pre-existing SC1090 warning in `rx9060xt-serve.sh` so the job passes.
- [x] Regression tests: engine setup wiring tests; dashboard setup helper and access
      snippet tests.

Verification for this pass: `tui` typecheck + 288 tests; dashboard lint + 192 tests +
build; engine `setup_test` (4 cases) and embedded dashboard page/artifact checks; 
shellcheck on `install.sh` and `engine/scripts/*.sh`. The workflow file was parsed
locally; GitHub has not run it yet. `install.sh` itself was not run end-to-end.

### Phase 1 — onboarding and trust (done 2026-12-29)

- [x] Put `empyrean init` in `--help`, `README.md`, and `docs/GUIDE.md`.
- [x] Clear first-run state when the fleet only has the placeholder model: the setup report
      filters `example-placeholder` / `REPLACE-ME.rad` out of installed models, flags
      `models_ready` false, adds a `placeholder_model` notice, and the Setup page shows a
      first-run callout and disables the GPU smoke test until a model exists.
- [x] Error backoff and stale indicators for dashboard polling: `Scope` polls with
      exponential timeout backoff and exposes `lastOk`/`stale`; `useFetched`, Setup,
      Settings, Logs, and Hub poll with backoff and keep showing the last answer with a
      stale banner instead of blanking the view.
- [x] Installer wrapper path, update/uninstall notes, disk-space check: wrapper honors
      `EMP_REPO_ROOT`, fails clearly when the entry is missing, installer checks free disk
      before building, and prints update/uninstall notes.
- [x] Clean up conflicting agent/doc sections: current keyless posture is stated first in
      both AGENTS files, stale tailnet-keyed and PATH-dep notes are corrected.

Verification for this pass: `tui` typecheck + 288 tests; dashboard lint (0 errors, 19
warnings) + 192 tests + build; engine `setup_test` (including placeholder filtering) and
dashboard page/artifact checks after `npm run embed`; `bash -n` and shellcheck on
`install.sh`. GitHub has not run the CI workflow, and `install.sh` was not run end-to-end.

### Phase 2 — performance (done 2026-12-29)

- [x] Cache the tunnel session book by path + modification time + size.
- [x] Replace JSON parse/dump in the status/describe path with structured data: `describe_obj()`
      feeds `status()` directly, so each model is no longer dumped to text and parsed back.
      (`/stats` still crosses its existing JSON route body — noted for a later pass.)
- [x] Probe idle cards at most 1 Hz while watched; `Front::snapshot()` takes one front lock
      for the whole status view and formatting happens outside it.
- [x] Downsample older history rows: the last `kRecentS` (120 s) stay at 5 Hz, older rows
      collapse to ~1 Hz by averaging. Worst-case rows per column drop from 18,000 to 4,080
      (~4.4x smaller), and a new test pins the downsampling and recent-window spacing.
- [x] Adaptive dashboard polling cadence: busy fleet/model scopes poll at 200 ms, idle scopes
      at 1 s, with error backoff kept from Phase 1.

Verification for this pass: dashboard lint (0 errors, 19 warnings) + 194 tests (14 files) +
build + embed; engine `history_test` (new downsampling case), `front_test`, `server_test`,
`dashboard_test`, `setup_test`, `dashboard_page`, and `artifact_sums` all passed.
Memory/CPU numbers are structural (row capacity, lock/probe counts), not a live-fleet
benchmark; no live fleet measurement was run.

### Phase 3 — quality and UX (done 2026-12-29)

- [x] Dashboard component and interaction tests: added server-rendered `bits.test.tsx`
      (KPI, state text, naming law, empty/legend) and `model-actions.test.ts` for the
      shared `modelActionState` interaction rules (pinned blocks unload, busy disables
      all, parked offers Restore). No DOM test dependency was added; browser click
      automation is still a later pass. Dashboard suite is now 16 files / 200 tests.
- [x] Accessibility and keyboard pass; fixed findings: program strip buttons now have
      accessible names and the ops table has a keyboard-operable op button; key scope
      toggles, endpoint choices, and log diagnostic chips expose `aria-pressed`; the
      chat thinking toggle and hub expander expose `aria-expanded`; active chat thread
      exposes `aria-current`; copy-key announces its copied state. No automated axe run
      (no new browser test tooling was added).
- [x] Decomposed the two TUI hotspots: `renderModelsView` now delegates the telemetry
      strip and advanced dialog to helpers (`renderModelsTelemetry`,
      `renderAdvancedDialog`); `runDoctorChecks` delegates fleet-config, KV capacity,
      KV calibration, endpoint exposure, memlock, firewall, and OMH/Hermes checks to
      named builders. The remaining model detail spec stays inline for a later pass.
      Added `tui/tsconfig.json` with `strict: true` and a `typecheck` script; fixed the
      7 strict errors and CI now runs `tsc --noEmit` against the config.
- [x] Queued early TUI keys during startup: `createEarlyInput` takes raw input before
      the legacy context scans run and replays buffered chunks after `runApp` attaches.
      Covered by `early-input.test.ts`; not exercised with a live terminal keypress.
- [x] Wire-contract drift tests: `HistoryBody` is now in the `api.ts` reads list and
      `dashboard_test` checks both model and fleet history bodies (fleet omits only
      `requests`); `fleet_guard_test` pins the core `/admin/fleet` top-level, host,
      warm-up, and model fields the dashboard reads. `/stats` and `/sessions` stay
      covered by the existing read-contract test.
- [x] Release strip step: `install.sh --strip` runs `strip --strip-unneeded` on each
      built engine binary (skipped with a warning when `strip` is missing).

Verification for this pass: TUI strict typecheck + 290 tests; dashboard lint (0 errors,
19 warnings) + 200 tests (16 files) + build + embed; engine `fleet_guard_test`,
`setup_test`, `history_test`, `dashboard_test`, `front_test`, `server_test`,
`dashboard_page`, and `artifact_sums` all passed after recording the new page header.
`bash -n` and shellcheck pass on `install.sh`. `install.sh --strip` itself was not run
(the box already has a built engine and a live config); the early-key path was tested
only through its unit test.

### Phase 4 — reliability and maintainability (done 2026-12-29)

- [x] Wire-contract pins are in place from Phase 3: `/history` model and fleet bodies and
      the core `/admin/fleet` top-level, host, warm-up, and model fields are pinned;
      `/stats` and `/sessions` stay covered by the read-contract test. No new drift was
      found in the wiring contract.
- [x] Alias-wiring regression pins with no alias pools: added a non-dry-run
      `setup_test` that writes real Hermes, Aider, and OpenCode configs under `TempHome`
      with no aliases or virtual pools. It asserts canonical ids are written, stale
      `active`/`fast` values are replaced, Hermes `local_aux` uses the canonical model,
      backups are kept, and the setup state records the wired harnesses.
- [x] Removed remaining stale alias writers and copy: `setup.cpp` local-aux Hermes
      compression now uses the canonical model id; generated `/connect.sh` defaults to
      the first concrete model and uses the canonical model for aux compression; TUI
      `connect` no longer invents `active` when no models are advertised; dashboard
      Settings no longer hardcodes `active`; `docs/AI-PROMPTS.md` describes canonical ids
      and optional virtual pools instead of assuming role aliases.

Verification for this pass: TUI strict typecheck + `test/connect.test.ts` (4 tests);
dashboard lint (0 errors, 19 warnings) + 200 tests (16 files) + build + embed; engine
`fleet_guard_test`, `setup_test` (including the new real-write case), `history_test`,
`dashboard_test`, `front_test`, `server_test`, `dashboard_page`, and `artifact_sums`
all passed after recording the new page header. The generated `/connect.sh` change was
compiled and exercised by the build only; it was not invoked against a live fleet.

### Phase 5 — TUI wiring end-to-end coverage (done 2026-12-29)

- [x] `empyrean setup --wire` end-to-end tests against a stub fleet cover the first
      canonical model id, `--dry-run`, and an empty model list (refuses without posting).
- [x] `empyrean connect` end-to-end tests with a stub endpoint and an isolated `HOME`
      cover canonical model and aux-config writes, the absence of `active`/`fast`, and
      the no-models error path that leaves no config behind.

Verification for this pass: TUI strict typecheck and full suite passed (296 tests).
No engine or dashboard source changed in this phase.

### Phase 6 — live dogfood pass (done 2026-12-29)

- [x] Rebuilt `engine/build/bin/empyrean` and restarted the local fleet unit. Before the
      restart the unit ran a 17:46 binary with the old setup copy and `--model active`
      remote commands. After the restart the live fleet serves canonical ids, the setup
      picker excludes virtual pools, `connect.sh` defaults to the first canonical model,
      and the dashboard Settings copy names virtual pools without hardcoding `active`.
- [x] Dogfooded live: CLI status/doctor/setup/models/url, dashboard Fleet/Setup/Chat/
      Model Hub/Network/Logs/Settings, API inference, dashboard Chat, `/connect.sh`
      dry-run in a temp HOME, and model unload. LFM3 1.7B loaded cold in 8.97 s, answered
      at 153 tok/s, and the dashboard Chat returned `DOGFOOD_OK`. The model was unloaded
      again so the fleet returned to its starting cold state.
- [x] Fixed two issues found while dogfooding: the TUI convert test wrote `tui/out.rad`
      into the repo (now writes to a temp dir and cleans up), and Doctor warned that KV
      capacity was unavailable while no model was loaded (now passes with a truthful
      message until a model is resident).

Observations left for operator decision: the live `/tmp/rx9060xt-radiance-active.yaml`
still defines virtual pools `active`/`flagship`/`fast`; they appear in `/health`,
`/v1/models`, the sidebar, and the Chat selector, and `active` is marked resident when
one member is loaded (status says 2 of 21 models resident with one real resident).
Doctor's keyless-exposure warning, hardcoded `/mnt` config warning, and port 8099
(rxinfer) warning are real config observations and were not changed.
