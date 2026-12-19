/**
 * Semantic mouse integration tests. These run with mouse capture explicitly enabled in
 * the headless harness; production enables it automatically outside headless mode.
 */
import { strict as assert } from "node:assert"
import test from "node:test"
import { createTestApp, type Frame } from "tui"
import { createStateStore } from "@json-render/core"

process.env.RADTUI_NO_RADCORE = "1"

import { renderGenUiSpec, type RenderedAction } from "../src/genui/renderer.ts"
import { createAppContext, createRadTuiApp, type RadTuiAppContext } from "../src/index.ts"

function makeApp(cols = 120, rows = 34) {
  const ctx = createAppContext()
  ctx.telemetry.apiReady = false
  ctx.telemetry.serverRunning = false
  const app = createTestApp({
    columns: cols,
    rows,
    ...createRadTuiApp(ctx, { headless: true, mouse: true }),
  })
  app.settle()
  return { ctx, app }
}

function locate(lines: string[], needle: string, occurrence = 0): { x: number; y: number } {
  let seen = 0
  for (let y = 0; y < lines.length; y++) {
    const x = lines[y]!.indexOf(needle)
    if (x >= 0) {
      if (seen === occurrence) return { x, y }
      seen++
    }
  }
  throw new Error(`not on screen: ${needle}\n${lines.join("\n")}`)
}

test("footer entries are real semantic buttons: clicking commands opens the palette", () => {
  const { ctx, app } = makeApp()
  const pos = locate(app.screen(), "ctrl+k commands")
  app.click(pos.x + 1, pos.y)
  app.settle()
  assert.equal(ctx.palette.open, true)
})

test("palette rows are clickable commands, including rows behind the modal input focus", () => {
  const { ctx, app } = makeApp()
  app.press("ctrl+k")
  app.settle()
  const pos = locate(app.screen(), "[Tab] Monitor & Logs")
  app.click(pos.x + 1, pos.y)
  app.settle()
  assert.equal(ctx.palette.open, false)
  assert.equal(ctx.screen, "logs")
})

test("hub table click selects safely; a quick second click activates the row", () => {
  const { ctx, app } = makeApp()
  app.press("ctrl+4")
  app.settle()
  assert.equal(ctx.hub.mode, "fit")
  const lines = app.screen()
  const headerY = lines.findIndex((line) => line.includes("Score") && line.includes("tok/s") && line.includes("Model"))
  assert.ok(headerY >= 0, `fit table header missing:\n${lines.join("\n")}`)
  assert.ok(headerY + 2 < lines.length, "fit table needs at least two data rows in the real library fixture")

  const before = ctx.hub.selectedId
  const rowY = headerY + 2
  app.click(5, rowY)
  app.settle()
  assert.notEqual(ctx.hub.selectedId, before, "first click should move the row selection")
  assert.equal(ctx.screen, "hub")
  assert.equal(ctx.hub.mode, "fit")
  assert.equal(ctx.download.step, 1)
  assert.equal(ctx.convert.step, 1)

  app.click(5, rowY)
  app.settle()
  const activated =
    ctx.hub.mode !== "fit" ||
    ctx.screen !== "hub" ||
    ctx.download.step === 2 ||
    ctx.convert.step === 3 ||
    ctx.toast.length > 0
  assert.equal(activated, true, "second click on the same row should activate it")
})

test("network access click selects without rebinding; explicit Apply button performs the action", () => {
  const { ctx, app } = makeApp()
  ctx.userConfig.bindMode = "localhost"
  ctx.network.selectedChoice = "localhost"
  app.press("ctrl+2")
  app.settle()

  const row = locate(app.screen(), "Tailscale Tailnet")
  app.click(row.x + 1, row.y)
  app.settle()
  assert.equal(ctx.network.selectedChoice, "tailnet")
  assert.equal(ctx.userConfig.bindMode, "localhost", "single row click must not rebind or navigate")

  const apply = locate(app.screen(), "[ Choose Access")
  app.click(apply.x + 1, apply.y)
  app.settle()
  assert.equal(ctx.userConfig.bindMode, "tailnet")
  assert.equal(ctx.screen, "models")
  assert.equal(ctx.models.returnToNetworkAfterStart, true)
})

test("clicking a text input positions the text cursor there", () => {
  const { ctx, app } = makeApp()
  app.press("/")
  app.type("qwen")
  app.settle()
  const pos = locate(app.screen(), "qwen")
  app.click(pos.x, pos.y)
  app.type("zz")
  app.settle()
  assert.equal(ctx.models.filterQuery.startsWith("zz"), true, `click did not move caret to start: ${ctx.models.filterQuery}`)
})

test("GenUI ActionButton is a real clickable semantic button and dispatches its catalog action", () => {
  let fired: RenderedAction | null = null
  const view = (frame: Frame) => {
    renderGenUiSpec({
      spec: {
        root: "root",
        elements: {
          root: { type: "Stack", props: { direction: "vertical" }, children: ["btn"] },
          btn: {
            type: "ActionButton",
            props: { label: "Launch", action: "start_preset", params: { preset: "qwen38" } },
          },
        },
      },
      store: createStateStore({}),
      frame,
      rect: frame.rect,
      idPrefix: "mouse-test",
      onAction: (action) => {
        fired = action
      },
    })
  }
  const app = createTestApp({ columns: 40, rows: 8, mouse: true, view })
  app.settle()
  const pos = locate(app.screen(), "Launch")
  app.click(pos.x, pos.y)
  app.settle()
  assert.ok(fired)
  assert.equal(fired!.action, "start_preset")
  assert.equal(fired!.params.preset, "qwen38")
})

test("dangerous footer clicks arm the same two-step confirm as the keyboard", () => {
  const ctx = createAppContext()
  ctx.telemetry.serverRunning = true
  ctx.telemetry.apiReady = true
  const app = createTestApp({
    columns: 120,
    rows: 34,
    ...createRadTuiApp(ctx, { headless: true, mouse: true }),
  })
  app.settle()
  const pos = locate(app.screen(), "x stop")
  app.click(pos.x + 1, pos.y)
  app.settle()
  assert.ok(ctx.toast.includes("press x again"), `expected armed confirm, got: ${ctx.toast}`)
  assert.equal(ctx.telemetry.serverRunning, true)
})

test("settings rows click-select then click-activate; telemetry mode cycles on activation", () => {
  const { ctx, app } = makeApp()
  ctx.userConfig.telemetryMode = "normal"
  app.press("6")
  app.settle()
  assert.equal(ctx.screen, "settings")

  const row = locate(app.screen(), "[General] Telemetry")
  ctx.settings.selectedId = "visual-cards"
  app.click(row.x + 1, row.y)
  app.settle()
  assert.equal(ctx.settings.selectedId, "telemetry-mode")
  assert.equal(ctx.userConfig.telemetryMode, "normal", "first click must not activate")

  app.click(row.x + 1, row.y)
  app.settle()
  assert.equal(ctx.userConfig.telemetryMode, "debug", "quick second click should activate the row")
})

test("workspace tab bar clicks switch tabs directly (navigation is not destructive)", () => {
  const { ctx, app } = makeApp()
  assert.equal(ctx.screen, "models")
  const pos = locate(app.screen(), "[2] Access")
  app.click(pos.x + 2, pos.y)
  app.settle()
  assert.equal(ctx.screen, "network")
  const settingsPos = locate(app.screen(), "[6] Settings")
  app.click(settingsPos.x + 2, settingsPos.y)
  app.settle()
  assert.equal(ctx.screen, "settings")
})

test("model rows click-select then click-activate; activating the running model opens chat", () => {
  const { ctx, app } = makeApp()
  const preset = ctx.models.presets.find((p) => p.id === "qwen38") ?? ctx.models.presets[0]
  assert.ok(preset, "real library fixture must contain at least one preset")
  ctx.telemetry.serverRunning = true
  ctx.telemetry.serverTarget = preset.id
  ctx.models.selectedId = preset.id
  app.settle()

  // move selection elsewhere so the first click is a pure selecting click
  const other = ctx.models.presets.find((p) => p.id !== preset!.id)
  if (other) ctx.models.selectedId = other.id
  app.settle()

  const row = locate(app.screen(), preset.friendlyName)
  app.click(row.x + 1, row.y)
  app.settle()
  assert.equal(ctx.models.selectedId, preset.id)
  assert.equal(ctx.screen, "models", "first click must not activate the model")

  app.click(row.x + 1, row.y)
  app.settle()
  assert.equal(ctx.screen, "chat", "second click activates the running model into chat")
})

test("armed danger confirm renders clickable confirm+cancel even under the toast; clicks complete or disarm it", async () => {
  const { ctx, app } = makeApp()
  ctx.telemetry.serverRunning = true
  ctx.telemetry.serverTarget = "qwen38"
  app.settle()
  app.press("x")
  app.settle()

  const footer = app.screen()[app.screen().length - 1]!
  assert.ok(footer.includes("press x again"), `armed confirm prompt missing from footer:\n${footer}`)
  assert.ok(footer.includes("esc cancel"), `clickable cancel missing from armed footer:\n${footer}`)

  // the second half of an accidental double-click must not confirm
  app.click(5, app.screen().length - 1)
  app.settle()
  assert.equal(ctx.models.busyMessage, "", "immediate click after arming must not execute")
  assert.ok(
    app.screen()[app.screen().length - 1]!.includes("esc cancel"),
    "confirm must still be armed after the ignored click — mouse release must not cancel it",
  )

  // a deliberate click after the double-click window executes
  await new Promise((resolve) => setTimeout(resolve, 700))
  app.click(5, app.screen().length - 1)
  app.settle()
  assert.equal(ctx.models.busyMessage, "Stopping model...")
})

test("clicking the armed confirm's cancel button disarms without executing", () => {
  const { ctx, app } = makeApp()
  ctx.telemetry.serverRunning = true
  ctx.telemetry.serverTarget = "qwen38"
  app.settle()
  app.press("x")
  app.settle()

  const footer = app.screen()[app.screen().length - 1]!
  const cancelCol = footer.indexOf("esc cancel")
  assert.ok(cancelCol > 0, `cancel button missing:\n${footer}`)
  app.click(cancelCol + 2, app.screen().length - 1)
  app.settle()
  assert.equal(ctx.models.busyMessage, "", "cancel must not execute the action")
  assert.ok(
    !app.screen()[app.screen().length - 1]!.includes("press x again"),
    "confirm must be disarmed after cancel click",
  )
})
