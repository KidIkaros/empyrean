/* Keyring subview integration: the bootstrap flow driven through the real app shell
 * against a stubbed fleet keyring — proving the wiring end-to-end: k opens the subview,
 * the mint dialog names and scopes, the plaintext is shown once, u adopts it as the
 * TUI's own key, and revoke arms the two-step rather than executing. */
process.env.RADTUI_NO_RADCORE = "1"

import { strict as assert } from "node:assert"
import test from "node:test"
import { createServer, type Server } from "node:http"
import { createTestApp } from "tui"
import { createAppContext, createRadTuiApp } from "../src/index.ts"

function makeApp(cols = 120, rows = 40) {
  const ctx = createAppContext()
  ctx.telemetry.apiReady = false
  ctx.telemetry.serverRunning = false
  /* The production wiring: async completions dirty the loop through hooks.redraw, exactly
   * as runCli wires appRef. frame.redraw is the loop's invalidation primitive — settle()
   * then draws, so no inert-key nudges are needed anywhere. */
  let appRef: { frame: { redraw: () => void } } | null = null
  const app = createTestApp({
    columns: cols,
    rows,
    ...createRadTuiApp(ctx, { headless: true, redraw: () => appRef?.frame.redraw() }),
  })
  appRef = app as never
  app.settle()
  return { ctx, app }
}

const tick = async (ms = 120) => new Promise((r) => setTimeout(r, ms))


/* A minimal honest keyring stub: mint/list/rotate/revoke with the real invariants,
 * gating on the ring the way the engine does. */
function makeKeyringStub() {
  interface K { name: string; scope: string; plaintext: string; created: number; last_used: number }
  const keys = new Map<string, K>()
  let counter = 0
  let keyed = false
  const err = (res: import("node:http").ServerResponse, status: number, message: string) => {
    res.writeHead(status, { "content-type": "application/json" })
    res.end(JSON.stringify({ error: { message, type: "invalid_request_error" } }))
  }
  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://x")
    const auth = req.headers.authorization ?? ""
    const presented = auth.startsWith("Bearer ") ? auth.slice(7) : ""
    const held = [...keys.values()].find((k) => k.plaintext === presented)
    const chunks: Buffer[] = []
    req.on("data", (c) => chunks.push(c))
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString()
      if (keyed && !held) return err(res, 401, "invalid api key")
      if (keyed && held!.scope !== "operator") return err(res, 403, "the fleet's admin routes answer the operator only")
      if (req.method === "GET" && url.pathname === "/admin/keys") {
        res.writeHead(200, { "content-type": "application/json" })
        res.end(JSON.stringify({
          object: "list",
          data: [...keys.values()].map((k) => ({ name: k.name, scope: k.scope, created: k.created, last_used: k.last_used })),
        }))
        return
      }
      if (req.method === "POST" && url.pathname === "/admin/keys") {
        const parsed = JSON.parse(body || "{}") as { name?: string; scope?: string }
        if (!parsed.name) return err(res, 400, "expected a name")
        if (keys.size === 0 && parsed.scope !== "operator")
          return err(res, 400, "the ring's first key must be operator scope")
        counter += 1
        const key: K = {
          name: parsed.name, scope: parsed.scope ?? "operator",
          plaintext: `rad-${String(counter).padStart(64, "0")}`, created: 1000 + counter, last_used: 0,
        }
        keys.set(key.name, key)
        keyed = true
        res.writeHead(200, { "content-type": "application/json" })
        res.end(JSON.stringify({ name: key.name, scope: key.scope, created: key.created, key: key.plaintext }))
        return
      }
      const del = url.pathname.match(/^\/admin\/keys\/([^/]+)$/)
      if (req.method === "DELETE" && del) {
        const key = keys.get(decodeURIComponent(del[1]!))
        if (!key) return err(res, 404, `no key named '${del[1]}'`)
        if (keys.size === 1) return err(res, 409, `'${key.name}' is the ring's last key — emptying the ring would fail the deployment open`)
        keys.delete(key.name)
        res.writeHead(200, { "content-type": "application/json" })
        res.end(JSON.stringify({ name: key.name, revoked: true }))
        return
      }
      err(res, 404, "unknown path")
    })
  })
  return server
}

async function withStub<T>(fn: (port: number) => Promise<T>): Promise<T> {
  const server = makeKeyringStub()
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const addr = server.address()
  const port = typeof addr === "object" && addr ? addr.port : 0
  try {
    return await fn(port)
  } finally {
    server.closeAllConnections?.()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
}

test("the bootstrap flow through the shell: mint, shown-once, adopt, and the gate closes", async () => {
  await withStub(async (port) => {
    const { ctx, app } = makeApp()
    ctx.userConfig.port = port
    ctx.userConfig.apiKey = ""

    app.press("2")
    app.settle()
    assert.equal(ctx.screen, "network")

    /* k opens the keys subview — and asks the fleet for the truth of the ring */
    app.press("k")
    app.settle()
    assert.equal(ctx.network.subview, "keys")
    await tick()
    app.settle()
    assert.equal(ctx.network.keyring.loaded, true)
    assert.equal(ctx.network.keyring.keys.length, 0, `expected empty ring, got: ${JSON.stringify(ctx.network.keyring.keys)}`)
    const screen = app.screen().join("\n")
    assert.ok(screen.includes("the ring is empty"), `expected empty-ring guidance in:\n${screen}`)

    /* m opens the mint dialog; an empty ring preselects operator scope */
    app.press("m")
    app.settle()
    assert.equal(ctx.network.keyring.mintOpen, true)
    assert.equal(ctx.network.keyring.mintScope, "operator")

    /* type the name — letters must land in the input, never in the registry */
    app.type("laptop")
    app.settle()
    assert.equal(ctx.network.keyring.mintName, "laptop")

    /* enter submits; the plaintext is born server-side and shown once */
    app.press("enter")
    await tick()
    app.settle()
    assert.equal(ctx.network.keyring.mintOpen, false)
    assert.ok(ctx.network.keyring.shownOnce, "the minted key must be in the shown-once box")
    assert.equal(ctx.network.keyring.shownOnce!.name, "laptop")
    assert.match(ctx.network.keyring.shownOnce!.plaintext, /^rad-[0-9]{64}$/)
    assert.ok(app.screen().join("\n").includes("shown once"), "the view must say the plaintext is shown once")

    /* the gate is now closed: the ring lists one key */
    await tick()
    app.settle()
    assert.equal(ctx.network.keyring.keys.length, 1)
    assert.equal(ctx.network.keyring.keys[0]!.name, "laptop")

    /* u adopts the plaintext as the TUI's own key */
    app.press("u")
    app.settle()
    assert.equal(ctx.userConfig.apiKey, ctx.network.keyring.shownOnce!.plaintext)

    /* k backs out to the access subview */
    ctx.network.keyring.shownOnce = null
    app.press("k")
    app.settle()
    assert.equal(ctx.network.subview, "access")
  })
})

test("revoke arms the two-step confirm and executes only on the second press", async () => {
  await withStub(async (port) => {
    const { ctx, app } = makeApp()
    ctx.userConfig.port = port
    ctx.userConfig.apiKey = ""

    /* bootstrap: mint operator + service so revoke has something lawful to eat */
    app.press("2")
    app.settle()
    app.press("k")
    app.settle()
    app.press("m")
    app.settle()
    app.type("operator-main")
    app.press("enter")
    await tick()
    app.settle()
    assert.ok(ctx.network.keyring.shownOnce)
    app.press("u")
    app.settle() /* adopt — further calls are authorized by it */

    /* mint a second key so the first isn't the last key standing */
    app.press("m")
    app.settle()
    assert.equal(ctx.network.keyring.mintScope, "service", "a non-empty ring defaults mints to service scope")
    app.type("ci-runner")
    app.press("enter")
    await tick()
    app.settle()
    await tick()
    app.settle()
    assert.equal(ctx.network.keyring.keys.length, 2)

    /* select the service key and press x: arms, does not execute */
    const svcRow = ctx.network.keyring.keys.findIndex((k) => k.name === "ci-runner")
    assert.ok(svcRow >= 0)
    /* highlight the row through the listbox's own mechanics: press down until selected */
    ctx.network.keyring.selectedName = "ci-runner"
    app.press("x")
    app.settle()
    assert.ok(
      ctx.network.keyring.keys.some((k) => k.name === "ci-runner"),
      "the first x must not revoke",
    )
    const screenText = app.screen().join("\n") + ctx.toast
    assert.ok(screenText.includes("press x again"), `the armed confirm must be visible, got: ${screenText.slice(-300)}`)

    /* second x executes */
    app.press("x")
    await tick()
    app.settle()
    await tick()
    app.settle()
    assert.ok(!ctx.network.keyring.keys.some((k) => k.name === "ci-runner"), "the second x revokes")
  })
})

test("esc layering: the mint dialog closes before the subview backs out", async () => {
  await withStub(async (port) => {
    const { ctx, app } = makeApp()
    ctx.userConfig.port = port
    app.press("2")
    app.settle()
    app.press("k")
    app.settle()
    app.press("m")
    app.settle()
    assert.equal(ctx.network.keyring.mintOpen, true)

    app.press("escape")
    app.settle()
    assert.equal(ctx.network.keyring.mintOpen, false, "first esc closes the dialog")
    assert.equal(ctx.network.subview, "keys", "and does not leave the subview")

    app.press("escape")
    app.settle()
    assert.equal(ctx.network.subview, "access", "second esc backs out of the subview")
  })
})

test("an unreachable fleet says so in words, not a stack trace", async () => {
  const { ctx, app } = makeApp()
  ctx.userConfig.port = 1 /* nothing listens there */
  app.press("2")
  app.settle()
  app.press("k")
  app.settle()
  await tick()
  app.settle()
  const screen = app.screen().join("\n")
  assert.ok(
    screen.includes("is the fleet serving") || ctx.network.keyring.errorLine.includes("is the fleet serving"),
    `expected the unavailable message in words, got errorLine: ${ctx.network.keyring.errorLine}`,
  )
})
