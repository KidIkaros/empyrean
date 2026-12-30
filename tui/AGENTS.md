# radtui — agent working notes

## Verify

- ENTRYPOINT TRUTH: `src/index.ts` is the runnable entry (`node src/index.ts init`).
  `src/cli.ts` is the command LIBRARY — running it directly evaluates the module and
  exits silently rc 0, which looks exactly like a broken wizard. An entire debugging
  spiral was lost to this; the tell is "no output but zero exit".

- `npm test` — node --test test/*.test.ts (98/98 as of the fleet-killer hardening).
  Tests MUST NEVER control real servers: PATHS serve-script/pid/meta/fleet-env are
  env-overridden to a stub control plane in test processes, and control assertions read
  the stub's invocation log. A test that can `rx9060xt-serve.sh stop` the production
  fleet is itself a fleet-killer — proven live, it killed the fleet mid-session.
- tsc has no project tsconfig; check with:
  `/usr/bin/tsc --noEmit --target esnext --module nodenext --moduleResolution nodenext --allowImportingTsExtensions --strict false --skipLibCheck src/index.ts`
- Runtime smoke test needs a pty (`script -qec` or a pty driver) — the app is a raw-mode TUI.
  Keys sent before ~3s of init are dropped.

## Module map after the createRadTuiApp decomposition (2026-12-18)

- `src/index.ts` is the composition root only (CC 4): it builds the layers and wires them.
  Never put behavior, rendering, or key logic back into it.
- `src/context.ts` — the state vocabulary (RadTuiAppContext, tab ids, createAppContext).
  Dependency direction is one-way: context <- app-actions <- app-registry <- views/keys.
- `src/app-actions.ts` — createAppActions: the behavior closures (the scratch-server
  lifecycle lives here; fleet-model control was stripped 2026-12-20, see the one-plane
  law below). They capture each
  other mutually inside one factory on purpose; split single closures out only when one
  exceeds ~CC 15. Frame access injects through deps.getFrame.
- `src/app-registry.ts` — createAppRegistry: the 64-entry action table + dispatch helpers.
  keys.ts owns semantics; this owns wiring intent to behavior.
- `src/views/frame.ts` — renderAppFrame: all chrome (top bar, body switch, tabs, footer,
  overlays). Owns latestFrame; the clipboard copies read it through getLatestFrame.
- `src/app-keys.ts` — createKeyHandler: after the mouse guard, global chords, and modal
  absorption, keys reach NOTHING but registry.dispatch.
- Verification loop for surgery here: tsc (command below) + npm test after EVERY increment;
  the compiler is the capture-analysis oracle — let it list what a moved block references.

## Architecture invariants (do not regress)

- THE ONE-PLANE LAW (2026-12-20, umbrella AGENTS.md is the full text — AMENDED same
  day by operator reversal): the TUI is the workshop, NOT a control plane. Fleet-model
  control was stripped in 2eec1344; the copy-command teaching design that replaced it
  was itself ruled a runaround by the operator ("how about some actual interface
  buttons instead of cheap ass keyboard keys?"). Choose ALONE is restored: Enter/click
  on a cold fleet-native row fires the exact one-shot stateless `/admin/models/<id>/choose`
  verb the dashboard button and CLI fire — one API, one authority, no TUI-held state.
  load/unload/park/pin/warm remain dashboard-only and must never return to this surface.
  Fleet-down activation chains the choose once systemd brings the unit up. What stays
  deliberately: process supervision (fleet start/stop is machine-ops), scratch
  dev-servers (the workshop's own universe), and the keyring as the documented
  root-of-trust recovery path.

- `src/keys.ts` is the single source of truth for activation semantics: key dispatch,
  footer rendering, and semantic mouse buttons all use it. Never add key/mouse handling
  inside views that duplicates registry actions — dialogs forward into the registry via
  `onDialogKey` because `Dialog` traps keys while open.
- Mouse semantics are deliberate: real controls (buttons/tabs/inputs/rows) are clickable;
  plain explanatory text stays inert. A first row click selects; only Enter or a quick
  second click activates. Enter is never destructive. Destructive actions use the
  registry's `danger` two-step for both keys and clicks.
- Presentation facts (hub list, model details) must derive from real data (fleet.yaml
  metadata, sysfs VRAM, file sizes, bench scorecard) — never hand-written per-model strings.
- Toasts overlay the footer row; footer-truth tests must not press keys that notify.
- Listbox typeahead is DISABLED everywhere (`typeahead: false`): single letters belong
  to the action registry, and a row whose name starts with one (StartLux vs [s]tart —
  real incident) otherwise hijacks the key so the action never fires. Search is the
  explicit / filter.
- Never stop an unidentified server: activation must refuse when telemetry cannot
  identify what is serving (auth-blind probing once made the fleet look like a foreign
  single-model server and clicking a model STOPPED THE FLEET). The guard lives in
  startModelById; invariant is "unidentified => no stop", regardless of auth state.
- Pid files outlive processes and pids get recycled: aliveness checks must verify
  /proc/<pid>/exe is really radiance — kill(pid,0) alone accepts ANY process. The
  rx9060xt-serve.sh is_alive got the same hardening, without which `stop` could
  sigterm whatever innocent process inherited the number.
- Async failure messages must be actionable: autotune surfaces the binary's own
  diagnosis line, server-start surfaces the engine log's first E-line, fleet API
  errors surface the engine's message field (never raw json, never TypeError: fetch
  failed), unreachable servers say so in words. A toast that says only "exit 1" is
  a dead end.
- Zero residents + high vram = the retention-leak signature (15.4 GiB once observed,
  503s on an empty card, restart-only fix). detectVramLeakSignature flags it in the
  models view; the 3.5 GiB threshold is conservative on purpose — the ~2 GiB desktop
  baseline must never false-positive.


## Keyring management surface (the keys subview, added with the engine keyring)

> CURRENT POSTURE: keys are retired in production (operator directive 2026-12-19; see
> `engine/AGENTS.md` "KEYS RETIRED"). Do not mint keys in production. This surface stays in
> the tree as dormant machinery and the documented root-of-trust recovery path if a keyed bind
> ever returns; do not delete it.

- Explicit keys are minted SERVER-SIDE through `/admin/keys` — the TUI never invents
  key material locally. The pre-keyring impromptu generation (`rad-` + 8 random bytes
  written into config) is gone and must never return: 64 bits of client-side entropy
  in a world of server-side 256-bit digested keys is a red-flag mechanic.
- `src/fleetkeys.ts` is the client: every call resolves a typed outcome (ok /
  unavailable / pre-keyring / unauthorized / forbidden / conflict / bad-request)
  because each failure class means a different operator action. Never collapse them
  into "error". The stub in test/fleetkeys.test.ts mirrors the engine's invariants —
  if they drift, the client lies to the operator.
- Concurrency design in `src/views/keyring.ts`: mutations serialize on `st.busy`, but
  reads do NOT — the initial list load must never swallow a fast mint (proven by test).
  The real stale-response guard is `refreshSeq`: only the latest list request may land.
  `busy` releases before `land()` runs because a mutation's completion chains a refresh.
- The credential the keys surface presents is `cfg.apiKey || shownOnce plaintext`:
  after the first mint the gate closes immediately, and without the just-minted
  plaintext the bootstrap flow would 401-dark its own list.
- Revoke is a registry `danger` two-step for keys AND clicks, per the destructive-action
  invariant. The engine's own invariants (never-empty ring, last-operator-never-leaves)
  refuse server-side with 409 — their message is the remedy and is shown whole.

## Headless-harness async rendering (discovered during keyring-ui tests)

- `settle()` only draws when the loop is dirty; async completions dirty nothing unless
  hooks.redraw fires. Unhandled keys do NOT dirty either (z-nudges are inert) — only
  keys that change controlled state do. The correct harness wiring mirrors runCli:
  pass `redraw: () => appRef?.frame.redraw()` into createRadTuiApp and set appRef after
  createTestApp — `frame.redraw` IS the loop's invalidation primitive. keyring-ui.test.ts
  shows the pattern; use it for any test awaiting async state.
- Registry actions with `keys: []` (dialog-internal invocations) never render in the
  footer: keys.ts footer() skips them, since keys[0] would be undefined. The footer
  documents keyboard truth; a keyless action has none.
- The keys surface resolves keys through resolveRadianceApiKey — the same chain as
  radcore (configured → process env → fleet.env → radtui env) — so a fleet.env rotation
  propagates. CONSEQUENCE FOR TESTS: the chain reads the empyrean fleet.env FIRST, and
  the npm test script must override RADTUI_EMPYREAN_FLEET_ENV_FILE as well as
  RADTUI_FLEET_ENV_FILE, or tests present the real production key to stub fleets and
  mysteriously 401. Production made this load-bearing: fleet.env now holds a live key.

## Telemetry auth correctness (added after the 401-spam fix)

- Never pass bearer keys in child-process argv. radcore internally resolves
  RADIANCE_API_KEY in this order: explicit config/CLI, process env,
  ~/.config/radiance/fleet.env, then ~/.config/radtui/env. radtui spawns radcore
  without --api-key; explicit keys are carried in the child environment instead.
- Protected endpoints (/v1/models, /admin/fleet, /stats) are not a right derived
  from public /health. fleet/stats may be queried only after /v1/models itself
  succeeds; a 401/403 enters exponential auth backoff (5s, 15s, 30s, then 60s)
  while passive GPU/process/log telemetry continues.
- The top-level TUI must surface that state as "Server up — API key needed" rather
  than looking like a model is merely starting.

## pid-identity invariant (production incident 2026-12-17)

- `/proc/<pid>/exe` readlink output carries a " (deleted)" suffix when the binary was
  replaced underneath a running server — isPidAlive strips it before comparing. Without the
  strip, a rebuilt-underneath fleet reads as not-running, and the serve script's "stale pid"
  path duplicated the production port with two live servers. Regression test emulates with a
  renamed deleted copy of /bin/sleep.

## Metrics audit tooling (unclebob/dryer+crapper+mutator, added 2026-12-18)

- Tools live at ~/.cache/vallum-bob-tools/{dryer,crapper,mutator} (KidIkaros pin
  commits per vallum's metrics.sh — upstream masters are dependency-broken).
  TypeScript is a first-class language in all three; C++ is unsupported.
- dryer src test — duplication; crapper --no-coverage src — complexity (exact);
  the coverage leg needs `npx c8 --reporter=lcov npm test` first, then
  --use-existing-coverage. WARNING: crapper's per-function coverage join is
  corrupt for node type-stripped TS (5200% coverage readings) — the c8 table
  itself is reliable, the CRAP join is not. Trust the complexity leg + c8's own table.
- mutator: `mutator --use-existing-coverage --test-command "$(pwd)/test/mutation-scope.sh"
  src/<file>` — the scope script carries the isolation env, never bare npm test
  against the real fleet. fleetkeys.ts baseline 2026-12-18: 63.4% initial kill,
  95.1% after hardening, remaining 2 survivors provably equivalent (throw-inside-try
  falls into the same fallback). .metrics/ and coverage/ are gitignored artifacts.
- c8 is a devDependency; install with --legacy-peer-deps (pre-existing tui peer
  conflict, not ours) and --min-release-age 7.

## Known upstream issues

- tui 0.5 `agentServer.listen()` discards its stop function — the process would hang on
  quit; `runCli` exits explicitly after teardown. Remove the workaround if tui fixes it.
- ctrl+digit requires the kitty keyboard protocol (framework enables `\x1b[>1u`); on legacy
  terminals bare digits are the fallback when not typing.

## Telemetry modes (Settings tab, added 2026-12-17)

- Three modes in user config (`telemetryMode`): passive / normal / debug.
  passive NEVER probes Radiance over HTTP automatically — radcore watch runs
  with `--passive` (sysfs GPU, pid/meta, logs only); fallback polling passes
  `includeApi:false`. normal/debug probe at 5s/1.2s cadence with auth backoff
  (5/15/30/60s) on 401/403.
- `configureWatcher()` in runCli re-diffs mode+apiKey every 1s and restarts
  the radcore watcher live — do not revert to spawn-once-at-startup.
- radcore re-resolves the API key EVERY probe (fleet.env rotation is live);
  the explicit radtui override is baked into the child env at spawn, which is
  why watcher restart on key change matters.
- The manual debug probe (Settings → advanced wall) always probes regardless
  of mode — that is the documented escape hatch, keep the copy honest.

## Mouse semantics (semantic-mouse pass, 2026-12-17)

- Mouse reports must NEVER enter the keyboard action registry: the press half of a
  click is consumed by its semantic component, but the RELEASE falls through to the
  app keys handler, where the danger-confirm "any other key cancels" rule treated it
  as a cancellation. `keys` returns false early for any item with `.mouse`.
- An armed danger confirm outranks the toast in the footer: the toast is what armed
  it, and rendering the toast instead hid the only control a mouse user could complete
  it with. Armed state renders confirm + `esc cancel` as real semantic buttons.
- Mouse confirm clicks within 600ms of the arm are ignored (`pendingArmedAt`): the
  second half of one accidental double-click gesture must not count as confirmation.
  Keyboard x-x stays two deliberate keystrokes with no guard.
- Row lists use `shouldActivateListValue` everywhere: first click selects, quick
  second click activates. Verified on models/hub/network/convert/download/settings.
- When probing mouse behavior in tests, needle strings can match box TITLES before
  list rows (`Telemetry probes` matched the detail panel title) — anchor on row-unique
  text like `[General] Telemetry`.

## Uncle Bob measurement harness (2026-12-18)

- crapper/mutator/dryer clones live in /tmp/unclebob (volatile — re-clone KidIkaros/<tool>).
  Each needs `.venv` pip pin `tree-sitter-language-pack==1.29.0` — the open `>=` requirement
  resolves to 2.x whose API dropped `download`/`get_parser` and the tools crash.
- Run from the repo root: `/tmp/unclebob/crapper/crapper --no-coverage src`,
  `/tmp/unclebob/dryer/dryer src`, mutation with `--no-coverage --max-workers 8 src/keys.ts`
  (68-69 sites, ~5-10 min; baseline must be green). Snapshots in .metrics/.
- keys.ts mutation score 95.7% — remaining survivors are documented equivalent mutants.
- Complexity hotspots crapper names: createRadTuiApp was CC 487, now decomposed (see module map) —
  the composition root swallowed the app), renderModelsView 158, runDoctorChecks 130.
  These are the refactor backlog, in order.

## radcore tunnel operations (added 2026-12-18, first cross-machine test)

- The tunnel is production infrastructure managed by systemd user units
  (`radcore-tunnel.service` on both domain and skygyard) — never leave it as a
  stray process: the original serve was a mutation-worker leftover that became
  production by accident. Mutation/test workers must not bind the real ports
  (9443/8098); the daemon spawn path in `cli.ts` has no isolation overrides yet.
- `tunnel allow` hot-reloads into running servers within ~2s (mtime watch) —
  no restart needed since commit bc3b792. Handshake failures and unauthorized
  peer hints are logged on both sides; check `journalctl --user -u radcore-tunnel`
  first when debugging.
- Machine A (domain) runs ufw: inbound 9443/tcp must be allowed or cross-machine
  connects die silently while loopback tests pass — a loopback test can never
  prove network reachability.
- vallum-protocol is a git dependency of radcore, pinned by lockfile commit —
  the path-deps era ended with publication (2026-12-18). Never reintroduce
  path deps on a local checkout: a fresh clone must build, and path deps break
  everywhere but the author's machine.

## VRL1 LAN presence — LIVE IN PRODUCTION (2026-12-19, ADR-0075 ratified)

- Both mesh members run presence-capable radcore: the workstation emits keyed beacons
  for skygyard to 239.255.73.17:51822 every 1.5s; skygyard verifies them and dials
  by discovery — "presence: dialing <addr> by discovery" in its tunnel journal is the
  healthy state. The tunnel wire contract now includes one 37-byte VPR1 provisioning
  frame per session before any application byte — a BREAKING change across versions:
  mixed old/new pairs corrupt or wedge. Never run mixed-version mesh members.
- Presence keys live in ~/.config/radtui/presence-keys.json (0600), keyed by peer pin
  fingerprint, first-write-wins. The serve side is the mint of record; re-pairing
  rotates. Losing the serve-side store is a continuity break by design — surface it,
  never silently re-mint history.
- Directional keys: emission/verification are derived per-direction from the root
  (both pin fingerprints, emitter first). A reflected or looped self-emission verifies
  as NOTHING — do not re-add source-address filtering; it only kills co-hosted presence.
- Same-box multicast loopback is broken on this kernel (raw sockets never loop) —
  /proc/net/igmp shows correct membership, so LAN delivery is fine; only co-hosted
  same-box verification is impossible here. Test two-machine or use unicast injection
  with the craft_beacon example.
- TEST HYGIENE: tunnel tests must isolate XDG_CONFIG_HOME before exercising the serve
  loop — an unisolated run mints ephemeral presence keys into the operator's REAL
  store (proven live; regression now pinned). Same class as the fleet-killer rule.
- skygyard deployment: root ssh works (mo is tailnet-denied); binary-push to
  /home/ikaaros/.local/bin/radcore (keep the radcore.pre-vrl1 backup pattern), then
  runuser -l ikaaros -c "XDG_RUNTIME_DIR=/run/user/$(id -u ikaaros) systemctl --user
  restart radcore-tunnel.service". Same Ubuntu/glibc as the workstation — no cross-build.
- radcore uses the git dependency on vallum-protocol, pinned by Cargo.lock (the old
  PATH-deps note is historical — never reintroduce path deps; a fresh clone must build).

## Operational naming (the empyrean rebrand, completed 2026-12-18)

- Binaries/commands: `empyrean-mesh` (mesh bridge — was radcore), `empyrean-tui`,
  `empyrean-hot`, `empyrean-unload`. Compat symlinks: radcore/radtui/radhot/radunload
  in ~/.local/bin all resolve to the empyrean names — keep them, muscle memory is load-bearing.
- systemd user units: `empyrean-mesh.service` (both machines — the tunnel),
  `empyrean-memory.service` (memory sidecar), `empyrean-tui.service`. No rad-* units remain.
- Config layout: `~/.config/empyrean/` is the product root — `mesh/` holds vallum identity,
  peers, presence keys (SECURITY-SENSITIVE — migrated from ~/.config/radtui, never regenerate
  the identity), `fleet.env` holds the operator keys. `~/.config/radiance/fleet.env` is a
  compat symlink to the canonical empyrean one. State (keyring, provenance) lives in
  `~/.cache/empyrean/`.
- Hermes integration: provider `empyrean` via per-user plugin `~/.hermes/plugins/`, keyless
  through the named `providers:` config entry — identical config on both machines; skygyard
  reaches the fleet through its own loopback tunnel listener, never the LAN IP.
- NOT renamed (deliberately): the repo working dirs (`radiance`, `radiance-tui`), the engine
  repo's internal scripts/binaries, the `.rad` format name, `RADIANCE_*` env vars (the engine
  dual-reads), telemetry JSON keys, the HuggingFace org name. Internal identifiers are invisible;
  external contracts are load-bearing.

## Onboarding wizard + design system (added 2026-12-18)

- `empyrean-tui init [--resume] [--yes]` — the onboarding wizard in src/init/. Chapters:
  preflight / engine / models / convert / tune / fleet / harnesses / identity / ceremony.
  Idempotent and resumable; state in ~/.config/empyrean/init-state.json (0600).
  `--yes` is the non-interactive scriptable path — it also wires ALL detected harnesses
  without asking, so it is consent-by-flag. RADTUI_INIT_STATE overrides the state path in tests.
- The ceremony chapter is load-bearing design, not decoration: onboarding ends in OUTPUT
  (first inference against the live fleet), never in installation. Do not reorganize it away.
- src/theme.ts is the design-token single source of truth: ember is the brand accent,
  aegis is CONTRACTUALLY RESERVED for cryptographic/security surface (pins, handshakes,
  tunnel state) — never use it decoratively. crimson is deliberately hue-shifted away from
  ember so failure never reads as brand. The dashboard tokens live in dashboard/src/index.css
  (--ember/--aegis/--stone, tailwind --color-* exposed); the old primary blue became aegis.
- GPU probe truth: one AMD card is several PCI functions; only the real GPU carries
  mem_info_vram_total — skip functions without it. pci.ids lags new silicon: rocm-smi
  --showproductname is the naming authority when present.
- fleet.yaml adoption rule: the wizard never writes a competing config — a deploy-dir
  fleet.yaml is adopted as-is; fresh machines get ~/.config/empyrean/fleet.yaml.
- Harness config writers are pure functions in src/init/harnesses.ts — hermes/aider are
  line-aware text surgery (commented yaml, never round-tripped), opencode is json merge.
  Backups (.pre-empyrean-bak) are automatic on every write.
- pty-driving the tui/prompt raw-mode multiselect from script/expect layers does not work
  reliably — verify wizard flows with --yes in a sandboxed HOME (os.homedir() follows $HOME).

## Leaderboard operations (added 2026-12-19, feature verified end-to-end)

- The board keys on CANONICAL container identity, never aliases: the engine echoes
  whatever id the request named, so measurement of "default" must resolve through
  /v1/models parent chains (resolveCanonicalModel). Keying on the alias produces
  perpetual new-key false positives — proven live in the recording sandbox.
- The correctness gate is a real degeneration screen (word/char dominance over
  visible completions), conservative by design. Reasoning models can absorb the
  whole token budget invisibly — screenedRuns 0 is a valid measurement, and the
  report's detail string states exactly what was screened. Never upgrade the
  detail language beyond what the screen actually checks.
- yes-mode NEVER prompts and NEVER uploads: contribution is an intentional act.
  The below-verdict path returns before any prompt-state write — the absence of
  ~/.config/empyrean/leaderboard-state.json after a yes-run is the correct signal.
- pkill/pgrep footgun: `pkill -f vhs` matches the invoking shell's own cmdline
  when the pattern appears in the command text. Split the pattern ("v""hs") or
  the shell kills itself mid-script and later edits silently never apply.
