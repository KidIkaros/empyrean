import { strict as assert } from "node:assert"
import test from "node:test"

import { ActionRegistry, matchShortcut, type KeyLike } from "../src/keys.ts"

function key(over: Partial<KeyLike>): KeyLike {
  return { name: "char", text: "", ctrl: false, alt: false, shift: false, alone: true, ...over }
}

interface Ctx {
  running: boolean
  log: string[]
}

function mkRegistry() {
  const reg = new ActionRegistry<Ctx>()
  reg.registerAll([
    {
      id: "start",
      keys: ["s"],
      scope: "models",
      when: (c) => !c.running,
      label: "start",
      run: (c) => c.log.push("start"),
    },
    {
      id: "stop",
      keys: ["x"],
      scope: "models",
      when: (c) => c.running,
      label: "stop server",
      danger: { confirm: "press x again to stop the server" },
      run: (c) => c.log.push("stop"),
    },
    {
      id: "inspect",
      keys: ["enter"],
      scope: "models",
      label: (c) => (c.running ? "open chat" : "start model"),
      run: (c) => c.log.push("inspect"),
    },
    { id: "palette", keys: ["ctrl+k"], scope: "global", label: "commands", run: (c) => c.log.push("palette") },
  ])
  return reg
}

test("matchShortcut: char keys match text, not key name", () => {
  assert.equal(matchShortcut(key({ text: "x" }), "x"), true)
  assert.equal(matchShortcut(key({ text: "k", ctrl: true }), "ctrl+k"), true)
  assert.equal(matchShortcut(key({ text: "k" }), "ctrl+k"), false)
  assert.equal(matchShortcut(key({ name: "enter" }), "enter"), true)
  assert.equal(matchShortcut(key({ name: "enter" }), "return"), false)
})

test("matchShortcut: bare chars do not fire when not alone (paste/composition)", () => {
  assert.equal(matchShortcut(key({ text: "x", alone: false }), "x"), false)
  /* ctrl-modified keys are not text input and may fire regardless */
  assert.equal(matchShortcut(key({ text: "k", ctrl: true, alone: false }), "ctrl+k"), true)
})

test("registry dispatches scoped actions", () => {
  const reg = mkRegistry()
  const ctx: Ctx = { running: false, log: [] }
  const res = reg.dispatch(key({ text: "s" }), "models", ctx)
  assert.equal(res.handled, true)
  assert.deepEqual(ctx.log, ["start"])
})

test("state predicates hide actions: s does nothing when running", () => {
  const reg = mkRegistry()
  const ctx: Ctx = { running: true, log: [] }
  const res = reg.dispatch(key({ text: "s" }), "models", ctx)
  assert.equal(res.handled, false)
  assert.deepEqual(ctx.log, [])
})

test("wrong scope does not dispatch", () => {
  const reg = mkRegistry()
  const ctx: Ctx = { running: false, log: [] }
  assert.equal(reg.dispatch(key({ text: "s" }), "logs", ctx).handled, false)
  assert.deepEqual(ctx.log, [])
})

test("danger action: first press arms, second press executes", () => {
  const reg = mkRegistry()
  const ctx: Ctx = { running: true, log: [] }
  const first = reg.dispatch(key({ text: "x" }), "models", ctx)
  assert.equal(first.handled, true)
  assert.equal(first.confirmPrompt, "press x again to stop the server")
  assert.deepEqual(ctx.log, []) // NOT executed yet — server still running

  const second = reg.dispatch(key({ text: "x" }), "models", ctx)
  assert.equal(second.handled, true)
  assert.equal(second.confirmPrompt, undefined)
  assert.deepEqual(ctx.log, ["stop"])
})

test("danger confirm expires", () => {
  const reg = mkRegistry()
  const ctx: Ctx = { running: true, log: [] }
  const t0 = 1000
  reg.dispatch(key({ text: "x" }), "models", ctx, t0)
  const late = reg.dispatch(key({ text: "x" }), "models", ctx, t0 + 10000)
  /* expired — this press re-arms instead of executing */
  assert.equal(late.confirmPrompt, "press x again to stop the server")
  assert.deepEqual(ctx.log, [])
})

test("other key cancels pending confirm without executing", () => {
  const reg = mkRegistry()
  const ctx: Ctx = { running: true, log: [] }
  reg.dispatch(key({ text: "x" }), "models", ctx)
  const res = reg.dispatch(key({ text: "s" }), "models", ctx)
  assert.equal(res.cancelled, true)
  assert.deepEqual(ctx.log, [])
  /* and x now re-arms instead of executing */
  const rearm = reg.dispatch(key({ text: "x" }), "models", ctx)
  assert.equal(rearm.confirmPrompt, "press x again to stop the server")
  assert.deepEqual(ctx.log, [])
})

test("enter is never destructive: inspect runs directly without confirm", () => {
  const reg = mkRegistry()
  const ctx: Ctx = { running: true, log: [] }
  const res = reg.dispatch(key({ name: "enter" }), "models", ctx)
  assert.equal(res.handled, true)
  assert.equal(res.confirmPrompt, undefined)
  assert.deepEqual(ctx.log, ["inspect"])
})

test("footer renders only currently-visible actions with state-aware labels", () => {
  const reg = mkRegistry()
  const stopped: Ctx = { running: false, log: [] }
  const running: Ctx = { running: true, log: [] }

  const fStopped = reg.footer("models", stopped)
  assert.ok(fStopped.some((f) => f.key === "s" && f.label === "start"))
  assert.ok(!fStopped.some((f) => f.key === "x"))
  assert.ok(fStopped.some((f) => f.label === "start model"))

  const fRunning = reg.footer("models", running)
  assert.ok(!fRunning.some((f) => f.key === "s"))
  assert.ok(fRunning.some((f) => f.key === "x" && f.danger))
  assert.ok(fRunning.some((f) => f.label === "open chat"))
})

test("global scope actions appear in every scope", () => {
  const reg = mkRegistry()
  const ctx: Ctx = { running: false, log: [] }
  for (const scope of ["models", "logs", "hub:fit"]) {
    assert.ok(reg.footer(scope, ctx).some((f) => f.label === "commands"), `missing in ${scope}`)
  }
})

test("runAction invokes the same registered action as a semantic click control", () => {
  const reg = mkRegistry()
  const ctx: Ctx = { running: false, log: [] }
  const res = reg.runAction("start", ctx)
  assert.equal(res.handled, true)
  assert.deepEqual(ctx.log, ["start"])
  assert.equal(reg.runAction("missing", ctx).handled, false)
  assert.equal(reg.canRun("start", ctx), true)
  ctx.running = true
  assert.equal(reg.runAction("start", ctx).handled, false, "when-gated actions cannot be clicked blind")
  assert.equal(reg.canRun("start", ctx), false)
})

test("runAction preserves danger two-step semantics for mouse activation", () => {
  const reg = mkRegistry()
  const ctx: Ctx = { running: true, log: [] }
  const first = reg.runAction("stop", ctx)
  assert.equal(first.confirmPrompt, "press x again to stop the server")
  assert.deepEqual(ctx.log, [])
  assert.equal(reg.pendingActionId(), "stop")
  const second = reg.runAction("stop", ctx)
  assert.equal(second.confirmPrompt, undefined)
  assert.deepEqual(ctx.log, ["stop"])
  assert.equal(reg.pendingActionId(), null)
})

test("pendingConfirm resolves the armed action's own confirm text", () => {
  /* Mutation-test gap: inverting the find predicate (=== to !==) survived the suite — the
   * wrong action's danger (or none) would resolve, and nothing pinned the correct one. The
   * armed action is deliberately not the first registered, so a wrong-action resolution
   * reads as null here rather than as a coincidental match. */
  const reg = mkRegistry()
  const ctx: Ctx = { running: true, log: [] }
  const armed = reg.dispatch(key({ text: "x" }), "models", ctx)
  assert.equal(armed.confirmPrompt, "press x again to stop the server")
  assert.equal(reg.pendingConfirm(ctx), "press x again to stop the server")
})

test("pending-* accessors read null with nothing armed", () => {
  /* Pins the null paths: replacing ?. with . survives only while no test reads these
   * accessors unarmed — the throw that mutant causes never happens. */
  const reg = mkRegistry()
  const ctx: Ctx = { running: false, log: [] }
  assert.equal(reg.pendingActionId(), null)
  assert.equal(reg.pendingArmedAt(), null)
  assert.equal(reg.pendingConfirm(ctx), null)
})
