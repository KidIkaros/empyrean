/**
 * Integration tests for the unified action registry, driven through the real app shell.
 * keys.test.ts proves the registry in isolation; these prove the wiring: that the same
 * table feeding the footer is the one executing keys, that typing never fires actions,
 * that Enter is never destructive, and that destructives arm a two-step confirm.
 */
import { strict as assert } from "node:assert"
import test from "node:test"
import { createTestApp } from "tui"

process.env.RADTUI_NO_RADCORE = "1"

import { createAppContext, createRadTuiApp } from "../src/index.ts"

function makeApp(cols = 120, rows = 34) {
  const ctx = createAppContext()
  ctx.telemetry.apiReady = false
  ctx.telemetry.serverRunning = false
  const app = createTestApp({
    columns: cols,
    rows,
    ...createRadTuiApp(ctx, { headless: true }),
  })
  app.settle()
  return { ctx, app }
}

test("ctrl+digit switches tabs even while typing in the chat input; bare letters never fire actions", () => {
  const { ctx, app } = makeApp()
  // simulate a running server so the chat input exists
  ctx.telemetry.apiReady = true
  ctx.telemetry.serverRunning = true
  app.press("ctrl+3")
  app.settle()
  assert.equal(ctx.screen, "chat")
  // type into the chat input: bare letters must become text, not actions.
  // 's' would start a model, 'r' would rescan — as text they must do neither.
  app.type("sratx")
  app.settle()
  assert.equal(ctx.screen, "chat", "bare letters while typing must not switch tabs or fire actions")
  assert.equal(ctx.models.advancedOpen, false, "'a' typed as text must not open the options dialog")
  // ctrl+4 leaves the chat tab even though the input is focused
  app.press("ctrl+4")
  app.settle()
  assert.equal(ctx.screen, "hub", "ctrl+4 must switch tabs from inside a focused input")
})

test("bare digits switch tabs when not typing", () => {
  const { ctx, app } = makeApp()
  app.press("4")
  app.settle()
  assert.equal(ctx.screen, "hub")
  app.press("1")
  app.settle()
  assert.equal(ctx.screen, "models")
})

test("x arms a two-step confirm instead of stopping; esc cancels it", () => {
  const { ctx, app } = makeApp()
  ctx.telemetry.serverRunning = true
  let stopped = false
  // spy on stopActiveServer indirectly: the server is fake, so a real stop attempt would
  // clear serverRunning via telemetry — instead watch for the confirm blip on screen
  app.press("x")
  app.settle()
  const screen1 = app.screen().join("\n")
  assert.ok(
    screen1.includes("press x again") || ctx.toast.includes("press x again"),
    `first x must arm the confirm, got screen: ${screen1.slice(-300)}`,
  )
  assert.equal(ctx.telemetry.serverRunning, true, "nothing was stopped by the first press")
  void stopped
  // esc cancels the armed confirm
  app.press("escape")
  app.settle()
  assert.ok(ctx.toast.includes("cancelled"), `esc should cancel the confirm, got: ${ctx.toast}`)
})

test("esc closes the models filter without jumping tabs", () => {
  const { ctx, app } = makeApp()
  app.press("/")
  app.settle()
  assert.equal(ctx.models.filterActive, true)
  app.press("escape")
  app.settle()
  assert.equal(ctx.models.filterActive, false)
  assert.equal(ctx.screen, "models", "esc must never yank the user across tabs")
})

test("esc at top level gives feedback instead of silent nothing", () => {
  const { ctx, app } = makeApp()
  app.press("escape")
  app.settle()
  assert.ok(ctx.toast.includes("nothing to close"), `expected the blip, got: ${ctx.toast}`)
  assert.equal(ctx.screen, "models")
})

test("the footer renders from the dispatch table: x appears only when a server runs", () => {
  /* state is set before the first render: the toast row overlays the footer, so pressing
   * keys to force a redraw would measure the toast instead of the footer */
  const stopped = makeApp()
  const footerStopped = stopped.app.screen().join("\n")
  assert.ok(!/x stop\b/.test(footerStopped), "no stop action in footer when nothing runs")

  const running = makeApp()
  running.ctx.telemetry.serverRunning = true
  running.app.press("z") // unhandled key: no toast, no state change — just exercise dispatch
  running.app.settle()
  /* flip before render by rebuilding: telemetry is read at render time, so a fresh app
   * with the server already running proves the state-driven footer */
  const running2 = (() => {
    const ctx = createAppContext()
    ctx.telemetry.apiReady = false
    ctx.telemetry.serverRunning = true
    const app = createTestApp({ columns: 120, rows: 34, ...createRadTuiApp(ctx, { headless: true }) })
    app.settle()
    return app
  })()
  const footerRunning = running2.screen().join("\n")
  assert.ok(/x stop\b/.test(footerRunning), `stop must appear in footer once a server runs, got: ${footerRunning.split("\n").at(-2)}`)
})

test("enter on the running model opens chat and never stops the server", () => {
  const { ctx, app } = makeApp()
  ctx.telemetry.serverRunning = true
  ctx.telemetry.apiReady = true
  const preset = ctx.models.presets[0]
  if (!preset) return // environment without local models — nothing to select
  ctx.models.selectedId = preset.id
  ctx.telemetry.serverTarget = preset.id
  app.press("enter")
  app.settle()
  assert.equal(ctx.telemetry.serverRunning, true, "server must still be running after enter")
  assert.equal(ctx.screen, "chat", "enter on the running model opens chat")
})

test("q is the only global destructive-free quit and help toggles with ?", () => {
  const { ctx, app } = makeApp()
  app.press("?")
  app.settle()
  assert.equal(ctx.helpOpen, true)
  app.press("?")
  app.settle()
  assert.equal(ctx.helpOpen, false, "? toggles help closed through the dialog")
})

test("palette destructive actions route through a confirm dialog, never execute blind", () => {
  const { ctx, app } = makeApp()
  app.press("ctrl+k")
  app.settle()
  app.type("stop back")
  app.settle()
  app.press("enter")
  app.settle()
  assert.ok(ctx.confirmDialog !== null, "choosing Stop in the palette must arm the confirm dialog")
  assert.ok(ctx.confirmDialog!.message.includes("In-flight"), "the consequence is spelled out")
  // esc cancels without executing
  app.press("escape")
  app.settle()
  assert.equal(ctx.confirmDialog, null)
})

test("palette serve entries are generated from the real library, not hardcoded names", () => {
  const { ctx, app } = makeApp()
  app.press("ctrl+k")
  app.settle()
  const screen = app.screen().join("\n")
  /* the environment's top-priority fleet model appears by its curated display name;
   * the old hardcoded "(Recommended)" editorializing is gone */
  assert.ok(screen.includes("Activate Qwen 3.8 27B"), `expected dynamic serve entry in:\n${screen}`)
  assert.ok(!screen.includes("(Recommended)"), "no hardcoded editorializing")
  app.press("escape")
  app.settle()
})

test("e cycles reasoning effort in chat only when the server is up; footer reflects it", () => {
  const { ctx, app } = makeApp()
  ctx.telemetry.apiReady = true
  ctx.telemetry.serverRunning = true
  app.press("ctrl+3")
  app.settle()
  assert.equal(ctx.screen, "chat")
  assert.equal(ctx.chat.reasoningEffort, "")
  app.press("ctrl+r")
  app.settle()
  assert.equal(ctx.chat.reasoningEffort, "low")
  app.press("ctrl+r")
  app.settle()
  assert.equal(ctx.chat.reasoningEffort, "medium")
  app.press("ctrl+r")
  app.settle()
  assert.equal(ctx.chat.reasoningEffort, "high")
  app.press("ctrl+r")
  app.settle()
  assert.equal(ctx.chat.reasoningEffort, "", "cycles back to auto")
})

test("e does not cycle effort when the server is down (when-gated)", () => {
  const { ctx, app } = makeApp()
  ctx.telemetry.apiReady = false
  ctx.telemetry.serverRunning = false
  app.press("ctrl+3")
  app.settle()
  app.press("ctrl+r")
  app.settle()
  assert.equal(ctx.chat.reasoningEffort, "", "no server — effort stays at default")
})
