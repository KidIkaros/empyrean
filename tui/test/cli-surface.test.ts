import assert from "node:assert/strict"
import { createServer, type Server } from "node:http"
import test from "node:test"

import { dispatchCliSubcommand } from "../src/cli.ts"
import { DEFAULT_USER_CONFIG } from "../src/config.ts"
import {
  assessFleetUnit,
  formatAuthTeaching,
  parseSystemdShow,
  resolveFleetModelTarget,
} from "../src/system.ts"

/* The operator's stateless CLI surface: supervision truth, keyless-posture teaching,
 * and canonical-id resolution. Pure pins for the logic, integration through the stub
 * control plane for the wiring — same fleet-killer isolation discipline as lifecycle. */

// ---------- pure: systemd unit assessment ----------

test("parseSystemdShow reads the key=value shape systemctl emits", () => {
  const show = parseSystemdShow("ActiveState=failed\nSubState=failed\nResult=start-limit-hit\nNRestarts=3\n")
  assert.equal(show.activeState, "failed")
  assert.equal(show.subState, "failed")
  assert.equal(show.result, "start-limit-hit")
  assert.equal(show.nRestarts, 3)
})

test("assessFleetUnit: failed + start-limit-hit is the cascade-death signature", () => {
  const a = assessFleetUnit(parseSystemdShow("ActiveState=failed\nResult=start-limit-hit\nNRestarts=3\n"))
  assert.equal(a.known, true)
  assert.equal(a.startLimited, true)
  assert.equal(a.failed, true)
  assert.equal(a.active, false)
})

test("assessFleetUnit: the older start-limit result spelling is caught too", () => {
  const a = assessFleetUnit(parseSystemdShow("ActiveState=failed\nResult=start-limit\n"))
  assert.equal(a.startLimited, true)
})

test("assessFleetUnit: a failed unit WITHOUT the rate limit is retriable — not the trap", () => {
  const a = assessFleetUnit(parseSystemdShow("ActiveState=failed\nResult=exit-code\n"))
  assert.equal(a.failed, true)
  assert.equal(a.startLimited, false)
})

test("assessFleetUnit: active and inactive units are healthy supervision states", () => {
  const active = assessFleetUnit(parseSystemdShow("ActiveState=active\nResult=success\n"))
  assert.equal(active.active, true)
  assert.equal(active.startLimited, false)
  const inactive = assessFleetUnit(parseSystemdShow("ActiveState=inactive\nResult=success\n"))
  assert.equal(inactive.startLimited, false)
  assert.equal(inactive.failed, false)
})

test("assessFleetUnit: no data means unknown, never a false alarm", () => {
  const a = assessFleetUnit(null)
  assert.equal(a.known, false)
  assert.equal(a.startLimited, false)
})

// ---------- pure: auth teaching ----------

test("formatAuthTeaching: production posture — loopback + trusted subnet keyless, tailnet keyed", () => {
  const line = formatAuthTeaching({
    loopbackKeyless: true,
    keylessRemoteAccess: false,
    keylessSubnets: ["192.168.1.0/24"],
  })
  assert.ok(line.includes("no key needed"), line)
  assert.ok(line.includes("loopback"), line)
  assert.ok(line.includes("192.168.1.0/24"), line)
  assert.ok(line.includes("tailnet"), line)
})

test("formatAuthTeaching: loopback-only posture never promises LAN keyless", () => {
  const line = formatAuthTeaching({ loopbackKeyless: true, keylessRemoteAccess: false, keylessSubnets: [] })
  assert.ok(line.includes("loopback"), line)
  assert.ok(!line.includes("subnet"), line)
  assert.ok(line.includes("Bearer"), line)
})

test("formatAuthTeaching: fully-keyed posture says so plainly", () => {
  const line = formatAuthTeaching({ loopbackKeyless: false, keylessRemoteAccess: false, keylessSubnets: [] })
  assert.ok(line.includes("required everywhere"), line)
})

test("formatAuthTeaching: unreachable server falls back to the conditional truth, never a fossil", () => {
  const line = formatAuthTeaching(null)
  assert.ok(line.includes("keyless on loopback"), line)
  assert.ok(line.includes("unless"), line)
  assert.ok(!line.includes("None (local only)"), "the dead binary framing must never return")
})

// ---------- pure: canonical-id resolution ----------

const MODELS = [
  { id: "qwen4-35b-a3b-disciplined-i4r" },
  { id: "qwen38-27b-iq3r-s-v4" },
  { id: "inkling-2-mini-iq4r-v4" },
]

test("resolveFleetModelTarget: exact id wins even when it is a prefix of nothing", () => {
  const r = resolveFleetModelTarget(MODELS, "inkling-2-mini-iq4r-v4")
  assert.deepEqual(r, { kind: "match", id: "inkling-2-mini-iq4r-v4" })
})

test("resolveFleetModelTarget: a unique substring resolves — the operator types 'disciplined'", () => {
  const r = resolveFleetModelTarget(MODELS, "disciplined")
  assert.deepEqual(r, { kind: "match", id: "qwen4-35b-a3b-disciplined-i4r" })
})

test("resolveFleetModelTarget: a unique prefix resolves", () => {
  const r = resolveFleetModelTarget(MODELS, "inkling")
  assert.deepEqual(r, { kind: "match", id: "inkling-2-mini-iq4r-v4" })
})

test("resolveFleetModelTarget: ambiguous input reports candidates, never guesses", () => {
  const r = resolveFleetModelTarget(MODELS, "qwen")
  assert.equal(r.kind, "ambiguous")
  if (r.kind === "ambiguous") {
    assert.equal(r.candidates.length, 2)
    assert.ok(r.candidates.includes("qwen4-35b-a3b-disciplined-i4r"))
  }
})

test("resolveFleetModelTarget: no match is honest", () => {
  assert.deepEqual(resolveFleetModelTarget(MODELS, "nemotron"), { kind: "none" })
})

test("resolveFleetModelTarget: case-insensitive because shells encourage lowercase but caps happen", () => {
  const r = resolveFleetModelTarget(MODELS, "DISCIPLINED")
  assert.deepEqual(r, { kind: "match", id: "qwen4-35b-a3b-disciplined-i4r" })
})

// ---------- integration: status surfaces the start-limit trap ----------

async function captureConsole<T>(fn: () => Promise<T>): Promise<{ out: string; result: T }> {
  const origLog = console.log
  const origErr = console.error
  let out = ""
  console.log = (...args: unknown[]) => { out += args.join(" ") + "\n" }
  console.error = (...args: unknown[]) => { out += args.join(" ") + "\n" }
  try {
    const result = await fn()
    return { out, result }
  } finally {
    console.log = origLog
    console.error = origErr
  }
}

function withStubUnitState<T>(active: string, result: string, fn: () => Promise<T>): Promise<T> {
  const saved = {
    a: process.env.RADTUI_STUB_SHOW_ACTIVE,
    r: process.env.RADTUI_STUB_SHOW_RESULT,
    s: process.env.RADTUI_STUB_SHOW_SUB,
    nr: process.env.RADTUI_NO_RADCORE,
  }
  process.env.RADTUI_STUB_SHOW_ACTIVE = active
  process.env.RADTUI_STUB_SHOW_RESULT = result
  process.env.RADTUI_STUB_SHOW_SUB = active === "failed" ? "failed" : "running"
  process.env.RADTUI_NO_RADCORE = "1"
  return fn().finally(() => {
    for (const [k, v] of Object.entries({ RADTUI_STUB_SHOW_ACTIVE: saved.a, RADTUI_STUB_SHOW_RESULT: saved.r, RADTUI_STUB_SHOW_SUB: saved.s, RADTUI_NO_RADCORE: saved.nr })) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }) as Promise<T>
}

test("empyrean status names the start-limit trap and its remedy when the unit is rate-limited", async () => {
  const { out } = await withStubUnitState("failed", "start-limit-hit", () =>
    captureConsole(() => dispatchCliSubcommand(["status"], DEFAULT_USER_CONFIG)),
  )
  assert.ok(out.includes("rate-limited"), `status must name the trap, got:\n${out}`)
  assert.ok(out.includes("reset-failed"), `status must teach the remedy, got:\n${out}`)
  assert.ok(out.includes("NOT self-heal"), `the consequence must be explicit, got:\n${out}`)
})

test("empyrean status is quiet about supervision when the unit is healthy", async () => {
  const { out } = await withStubUnitState("active", "success", () =>
    captureConsole(() => dispatchCliSubcommand(["status"], DEFAULT_USER_CONFIG)),
  )
  assert.ok(!out.includes("rate-limited"), `no false alarm, got:\n${out}`)
  assert.ok(!out.includes("reset-failed"), `no false remedy, got:\n${out}`)
})

// ---------- integration: choose resolution end-to-end through a stub fleet ----------

interface StubFleet {
  server: Server
  port: number
  chosen: string[]
  close: () => Promise<void>
}

async function startStubFleet(modelIds: string[]): Promise<StubFleet> {
  const chosen: string[] = []
  const server = createServer((req, res) => {
    const url = req.url ?? ""
    if (req.method === "GET" && url === "/health") {
      res.writeHead(200, { "content-type": "application/json" })
      res.end("{}")
      return
    }
    if (req.method === "GET" && url === "/v1/models") {
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ data: modelIds.map((id) => ({ id })) }))
      return
    }
    if (req.method === "GET" && url === "/admin/fleet") {
      res.writeHead(200, { "content-type": "application/json" })
      res.end(
        JSON.stringify({
          version: "test",
          uptime_s: 100,
          models: modelIds.map((id) => ({
            id,
            state: "cold",
            in_flight: 0,
            waiting: 0,
            aliases: [],
            placement: "",
            pinned: false,
          })),
        }),
      )
      return
    }
    const chooseMatch = url.match(/^\/admin\/models\/([^/]+)\/choose$/)
    if (req.method === "POST" && chooseMatch) {
      chosen.push(decodeURIComponent(chooseMatch[1]))
      res.writeHead(202, { "content-type": "application/json" })
      res.end(JSON.stringify({ ok: true }))
      return
    }
    res.writeHead(404, { "content-type": "application/json" })
    res.end("{}")
  })
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r))
  const addr = server.address()
  if (!addr || typeof addr === "string") throw new Error("no bind")
  return {
    server,
    port: addr.port,
    chosen,
    close: () => new Promise<void>((r) => server.close(() => r())),
  }
}

test("empyrean fleet choose disciplined resolves the canonical id end-to-end", async () => {
  process.env.RADTUI_NO_RADCORE = "1"
  const fleet = await startStubFleet(["qwen4-35b-a3b-disciplined-i4r", "inkling-2-mini-iq4r-v4"])
  try {
    const { out, result } = await captureConsole(() =>
      dispatchCliSubcommand(["fleet", "choose", "disciplined"], { ...DEFAULT_USER_CONFIG, port: fleet.port, apiKey: "" }),
    )
    assert.equal(result.handled, true)
    assert.deepEqual(
      fleet.chosen,
      ["qwen4-35b-a3b-disciplined-i4r"],
      `the canonical id must reach the engine, got: ${JSON.stringify(fleet.chosen)} out: ${out}`,
    )
  } finally {
    await fleet.close()
    delete process.env.RADTUI_NO_RADCORE
  }
})

test("empyrean fleet choose with an ambiguous fragment refuses and lists candidates", async () => {
  process.env.RADTUI_NO_RADCORE = "1"
  const fleet = await startStubFleet(["qwen4-35b-a3b-disciplined-i4r", "qwen38-27b-iq3r-s-v4"])
  try {
    const { out, result } = await captureConsole(() =>
      dispatchCliSubcommand(["fleet", "choose", "qwen"], { ...DEFAULT_USER_CONFIG, port: fleet.port, apiKey: "" }),
    )
    assert.equal(result.handled, true)
    assert.notEqual(result.exitCode, 0)
    assert.equal(fleet.chosen.length, 0, "an ambiguous choice must never reach the engine")
    assert.ok(out.includes("ambiguous"), `the refusal must say why, got:\n${out}`)
    assert.ok(out.includes("qwen4-35b-a3b-disciplined-i4r"), "candidates listed")
    assert.ok(out.includes("qwen38-27b-iq3r-s-v4"), "candidates listed")
  } finally {
    await fleet.close()
    delete process.env.RADTUI_NO_RADCORE
  }
})

test("empyrean fleet choose with no match names the known ids", async () => {
  process.env.RADTUI_NO_RADCORE = "1"
  const fleet = await startStubFleet(["inkling-2-mini-iq4r-v4"])
  try {
    const { out, result } = await captureConsole(() =>
      dispatchCliSubcommand(["fleet", "choose", "nemotron"], { ...DEFAULT_USER_CONFIG, port: fleet.port, apiKey: "" }),
    )
    assert.notEqual(result.exitCode, 0)
    assert.equal(fleet.chosen.length, 0)
    assert.ok(out.includes("no fleet model matches"), `got:\n${out}`)
    assert.ok(out.includes("inkling-2-mini-iq4r-v4"), "known ids listed")
  } finally {
    await fleet.close()
    delete process.env.RADTUI_NO_RADCORE
  }
})

// ---------- integration: doctor names the supervision trap ----------

test("empyrean doctor fails the fleet-unit check with the remedy when start-limited", async () => {
  const { createAppContext } = await import("../src/context.ts")
  const { runDoctorChecks } = await import("../src/system.ts")
  const ctx = createAppContext()
  await withStubUnitState("failed", "start-limit-hit", async () => {
    const checks = await runDoctorChecks(DEFAULT_USER_CONFIG, ctx.telemetry)
    const unit = checks.find((c) => c.id === "fleet-unit-supervision")
    assert.ok(unit, "the supervision check must exist")
    assert.equal(unit.status, "fail")
    assert.ok(unit.summary.includes("NOT self-heal"), `the consequence must be explicit: ${unit.summary}`)
    assert.ok(unit.fixHint?.includes("reset-failed"), `the remedy must be actionable: ${unit.fixHint}`)
    assert.ok(unit.fixHint?.includes("empyrean start"), `the recovery path must be one command away: ${unit.fixHint}`)
  })
})

test("empyrean doctor passes the fleet-unit check when supervision is healthy", async () => {
  const { createAppContext } = await import("../src/context.ts")
  const { runDoctorChecks } = await import("../src/system.ts")
  const ctx = createAppContext()
  await withStubUnitState("active", "success", async () => {
    const checks = await runDoctorChecks(DEFAULT_USER_CONFIG, ctx.telemetry)
    const unit = checks.find((c) => c.id === "fleet-unit-supervision")
    assert.ok(unit, "the supervision check must exist")
    assert.equal(unit.status, "pass")
    assert.ok(!unit.fixHint, `a healthy check carries no remedy: ${unit.fixHint}`)
  })
})
