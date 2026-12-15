# radtui — agent working notes

## Verify

- `npm test` — node --test test/*.test.ts (currently 50/50; tests run against the REAL
  radiance checkout at ../radiance via PATHS, so environment fixtures matter)
- tsc has no project tsconfig; check with:
  `/usr/bin/tsc --noEmit --target esnext --module nodenext --moduleResolution nodenext --allowImportingTsExtensions --strict false --skipLibCheck src/index.ts`
- Runtime smoke test needs a pty (`script -qec` or a pty driver) — the app is a raw-mode TUI.
  Keys sent before ~3s of init are dropped.

## Architecture invariants (do not regress)

- `src/keys.ts` is the single source of truth for keybindings: dispatch AND footer render
  from it. Never add key handling inside views that duplicates registry actions — dialogs
  forward into the registry via `onDialogKey` because `Dialog` traps keys while open.
- Enter is never destructive. Destructive actions use the registry's `danger` two-step.
- Presentation facts (hub list, model details) must derive from real data (fleet.yaml
  metadata, sysfs VRAM, file sizes, bench scorecard) — never hand-written per-model strings.
- Toasts overlay the footer row; footer-truth tests must not press keys that notify.

## Known upstream issues

- tui 0.5 `agentServer.listen()` discards its stop function — the process would hang on
  quit; `runCli` exits explicitly after teardown. Remove the workaround if tui fixes it.
- ctrl+digit requires the kitty keyboard protocol (framework enables `\x1b[>1u`); on legacy
  terminals bare digits are the fallback when not typing.
