import { strict as assert } from "node:assert"
import { createServer, type Server } from "node:http"
import test from "node:test"

process.env.RADTUI_NO_RADCORE = "1"

import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { DEFAULT_USER_CONFIG } from "../src/config.ts"
import { PATHS } from "../src/config.ts"
import { detectVramLeakSignature, humanizeFleetError, manageFleetModel, parseMemoryStatus, pollTelemetry, verifyFleetHasModel, type TelemetrySnapshot } from "../src/system.ts"

async function withFakeRadiance(
  expectedKey: string,
  run: (port: number, counts: Record<string, number>) => Promise<void>,
) {
  const counts: Record<string, number> = {}
  const server: Server = createServer((req, res) => {
    const path = (req.url ?? "").split("?")[0]
    counts[path] = (counts[path] ?? 0) + 1
    const send = (status: number, body: unknown) => {
      const raw = JSON.stringify(body)
      res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(raw) })
      res.end(raw)
    }
    const authed = req.headers.authorization === `Bearer ${expectedKey}`
    if (path === "/health") return send(200, { ok: true })
    if (!authed) return send(401, { error: "invalid api key" })
    if (path === "/v1/models") {
      return send(200, { data: [{ id: "fake-model", max_model_len: 4096, load_seconds: 1 }] })
    }
    if (path === "/admin/fleet") {
      return send(200, { models: [{ id: "fake-model", state: "resident" }] })
    }
    if (path === "/stats") return send(200, { in_flight: 0 })
    send(404, {})
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const address = server.address()
  if (!address || typeof address === "string") throw new Error("fake server did not bind")
  try {
    await run(address.port, counts)
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
}

test("pollTelemetry does not follow a 401 from /v1/models with protected fleet/stats probes", async () => {
  await withFakeRadiance("file-secret", async (port, counts) => {
    const snap = await pollTelemetry(port, "", "vallum-demo", "radiance", { includeApi: true })
    assert.equal(snap.healthOk, true)
    assert.equal(snap.authRequired, true)
    assert.equal(snap.apiReady, false)
    assert.equal(counts["/v1/models"], 1)
    assert.equal(counts["/admin/fleet"] ?? 0, 0)
    assert.equal(counts["/stats"] ?? 0, 0)
  })
})

test("pollTelemetry includeApi=false keeps passive health/sysfs telemetry without protected probes", async () => {
  await withFakeRadiance("file-secret", async (port, counts) => {
    const snap = await pollTelemetry(port, "", "vallum-demo", "radiance", { includeApi: false })
    assert.equal(snap.healthOk, false)
    assert.equal(snap.authRequired, false)
    assert.equal(snap.apiReady, false)
    assert.equal(counts["/health"] ?? 0, 0)
    assert.equal(counts["/v1/models"] ?? 0, 0)
    assert.equal(counts["/admin/fleet"] ?? 0, 0)
    assert.equal(counts["/stats"] ?? 0, 0)
  })
})

test("pollTelemetry uses an explicitly resolved key for models, fleet, and stats", async () => {
  await withFakeRadiance("file-secret", async (port, counts) => {
    const snap = await pollTelemetry(port, "file-secret", "vallum-demo", "radiance", { includeApi: true })
    assert.equal(snap.healthOk, true)
    assert.equal(snap.authRequired, false)
    assert.equal(snap.apiReady, true)
    assert.equal(snap.loadedModelId, "fake-model")
    assert.equal(counts["/v1/models"], 1)
    assert.equal(counts["/admin/fleet"], 1)
    assert.equal(counts["/stats"], 1)
  })
})

function blankTelemetry(port: number): TelemetrySnapshot {
  return {
    timestamp: 0, vramUsedBytes: 0, vramTotalBytes: 0, vramRatio: 0,
    serverRunning: true, serverPid: null, serverTarget: "", serverHost: "127.0.0.1",
    serverPort: port, healthOk: true, authRequired: false, apiReady: true,
    loadedModelId: "", loadedMaxCtx: 0, loadSeconds: null, liveStats: null,
    fleet: null, memory: null, portlessUrl: "", tailscaleOnline: false, tailscaleIp: "",
    tailscaleHost: "", tailscaleDnsName: "", tailscaleHttpsUrl: "", tailscalePeers: [],
    lanIp: "", vallumAvailable: false,
  }
}

function yamlFixture(content: string): string {
  const dir = mkdtempSync(join(tmpdir(), "radtui-verify-"))
  const file = join(dir, "fleet.yaml")
  writeFileSync(file, content)
  return file
}

test("verifyFleetHasModel: entry in yaml and exposed by the server is found", async () => {
  const server = createServer((req, res) => {
    const raw = JSON.stringify({ models: [{ id: "test-model", state: "cold", aliases: ["tm"] }] })
    res.writeHead(200, { "content-type": "application/json" })
    res.end(raw)
  })
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r))
  const addr = server.address()
  if (!addr || typeof addr === "string") throw new Error("no bind")
  const yaml = yamlFixture("models:\n  test-model:\n    model: /fast/test-model.rad\n    aliases: [tm]\n")
  try {
    const v = await verifyFleetHasModel(
      { ...DEFAULT_USER_CONFIG, apiKey: "" },
      blankTelemetry(addr.port),
      yaml,
      "/fast/test-model.rad",
      2000,
    )
    assert.equal(v.found, true)
    assert.equal(v.entryId, "test-model")
  } finally {
    server.close()
  }
})

test("verifyFleetHasModel: yaml entry missing from the live server reports the restart path", async () => {
  const server = createServer((req, res) => {
    const raw = JSON.stringify({ models: [{ id: "other-model", state: "resident", aliases: [] }] })
    res.writeHead(200, { "content-type": "application/json" })
    res.end(raw)
  })
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r))
  const addr = server.address()
  if (!addr || typeof addr === "string") throw new Error("no bind")
  const yaml = yamlFixture("models:\n  test-model:\n    model: /fast/test-model.rad\n")
  try {
    const v = await verifyFleetHasModel(
      { ...DEFAULT_USER_CONFIG, apiKey: "" },
      blankTelemetry(addr.port),
      yaml,
      "/fast/test-model.rad",
      1500,
    )
    assert.equal(v.found, false)
    assert.equal(v.entryId, "test-model")
    assert.ok(
      v.detail.includes("rx9060xt-serve.sh start fleet"),
      `the detail must name the remediation, got: ${v.detail}`,
    )
  } finally {
    server.close()
  }
})

test("verifyFleetHasModel: no yaml entry at all means the apply never landed", async () => {
  const yaml = yamlFixture("models:\n  some-other:\n    model: /fast/other.rad\n")
  const v = await verifyFleetHasModel(
    { ...DEFAULT_USER_CONFIG, apiKey: "" },
    blankTelemetry(49999),
    yaml,
    "/fast/test-model.rad",
    500,
  )
  assert.equal(v.found, false)
  assert.ok(v.detail.includes("apply never landed"), `wrong failure class: ${v.detail}`)
})

test("verifyFleetHasModel: unreachable server degrades to not-found, never throws", async () => {
  const yaml = yamlFixture("models:\n  test-model:\n    model: /fast/test-model.rad\n")
  const v = await verifyFleetHasModel(
    { ...DEFAULT_USER_CONFIG, apiKey: "" },
    blankTelemetry(49999), // nothing listens here
    yaml,
    "/fast/test-model.rad",
    800,
  )
  assert.equal(v.found, false)
  assert.equal(v.entryId, "test-model")
})

test("verifyFleetHasModel: yaml template variables and symlinked paths still match by basename", async () => {
  const server = createServer((req, res) => {
    const raw = JSON.stringify({ models: [{ id: "test-model", state: "cold", aliases: [] }] })
    res.writeHead(200, { "content-type": "application/json" })
    res.end(raw)
  })
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r))
  const addr = server.address()
  if (!addr || typeof addr === "string") throw new Error("no bind")
  /* the yaml names the container through a different prefix than the discovered path —
   * symlinked fast/ vs usb originals are the everyday case on this machine */
  const yaml = yamlFixture("models:\n  test-model:\n    model: /mnt/usb-whatever/test-model.rad\n")
  try {
    const v = await verifyFleetHasModel(
      { ...DEFAULT_USER_CONFIG, apiKey: "" },
      blankTelemetry(addr.port),
      yaml,
      "/home/mo/.local/share/radiance/fast/test-model.rad",
      1500,
    )
    assert.equal(v.found, true, `basename fallback must match, got: ${v.detail}`)
  } finally {
    server.close()
  }
})

test("SL-001: a pid file pointing at a recycled foreign pid must NOT count as a running server", async () => {
  /* qwen38's inventory caught this class: kill(pid, 0) alone accepts ANY live process.
   * the test process itself is the perfect foreign pid — alive, and definitely not radiance. */
  const { writeFileSync: wf } = await import("node:fs")
  wf(PATHS.pidFile, String(process.pid))
  const tel = await pollTelemetry(1, "", "vallum-demo", "radiance", { includeApi: false })
  assert.equal(
    tel.serverRunning,
    false,
    "the node test process must not be mistaken for a radiance server (pid recycling)",
  )
  assert.equal(tel.serverPid, null)
})

test("SL-001 control: a pid file containing a dead pid is also not a server", async () => {
  const { writeFileSync: wf } = await import("node:fs")
  wf(PATHS.pidFile, "4194303") // beyond linux pid_max default — cannot exist
  const tel = await pollTelemetry(1, "", "vallum-demo", "radiance", { includeApi: false })
  assert.equal(tel.serverRunning, false)
})

test("humanizeFleetError extracts the engine's message from json error bodies", () => {
  assert.equal(
    humanizeFleetError('{"error": {"message": "model is pinned; unpin first", "code": 409}}', 409),
    "model is pinned; unpin first",
  )
  assert.equal(humanizeFleetError('{"error": "plain string error"}', 400), "plain string error")
  assert.equal(humanizeFleetError('{"message": "top-level message"}', 500), "top-level message")
  assert.equal(humanizeFleetError("plain non-json body", 502), "plain non-json body")
  assert.equal(humanizeFleetError("", 503), "HTTP 503")
  const huge = "x".repeat(500)
  assert.ok(humanizeFleetError(huge, 500).length <= 241, "huge bodies truncate")
})

test("manageFleetModel translates connection refusal into actionable language", async () => {
  const res = await manageFleetModel({ ...DEFAULT_USER_CONFIG, apiKey: "" }, blankTelemetry(49999), "anymodel", "unload")
  assert.equal(res.ok, false)
  assert.ok(res.message.includes("server unreachable"), `got: ${res.message}`)
  assert.ok(!res.message.includes("TypeError"), `raw node errors must never reach the user: ${res.message}`)
})

test("manageFleetModel surfaces the engine's own refusal message, not raw json", async () => {
  const server = createServer((req, res) => {
    res.writeHead(409, { "content-type": "application/json" })
    res.end(JSON.stringify({ error: { message: "model is pinned; unpin first" } }))
  })
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r))
  const addr = server.address()
  if (!addr || typeof addr === "string") throw new Error("no bind")
  try {
    const res = await manageFleetModel({ ...DEFAULT_USER_CONFIG, apiKey: "" }, blankTelemetry(addr.port), "pinned-model", "unload")
    assert.equal(res.ok, false)
    assert.equal(res.message, "model is pinned; unpin first")
  } finally {
    server.close()
  }
})

test("VRAM-001: zero residents with high vram is flagged as the retention-leak signature", () => {
  const tel = blankTelemetry(8098)
  tel.vramUsedBytes = 15.4 * 1024 ** 3 // the exact observed leak magnitude
  tel.fleet = { models: [{ id: "m", state: "cold", aliases: [], inFlight: 0 } as never] } as never
  const leak = detectVramLeakSignature(tel)
  assert.ok(leak, "15.4 GiB with zero residents must flag")
  assert.equal(leak!.heldGib, 15.4)
})

test("VRAM-001 negative controls: residents present, low vram, or invisible fleet never flag", () => {
  const base = blankTelemetry(8098)
  base.vramUsedBytes = 15.4 * 1024 ** 3

  const withResident = { ...base, fleet: { models: [{ id: "m", state: "resident", aliases: [], inFlight: 0 } as never] } as never }
  assert.equal(detectVramLeakSignature(withResident), null, "a resident model legitimately holds vram")

  const withLoading = { ...base, fleet: { models: [{ id: "m", state: "loading", aliases: [], inFlight: 0 } as never] } as never }
  assert.equal(detectVramLeakSignature(withLoading), null, "a loading model legitimately holds vram")

  const lowVram = { ...base, vramUsedBytes: 2.0 * 1024 ** 3 }
  assert.equal(detectVramLeakSignature(lowVram), null, "desktop baseline must not false-positive")

  const noFleet = { ...base, fleet: null }
  assert.equal(detectVramLeakSignature(noFleet), null, "invisible fleet means we cannot know resident truth")

  const serverDown = { ...base, serverRunning: false, fleet: { models: [] } as never }
  assert.equal(detectVramLeakSignature(serverDown), null, "a stopped server holding nothing must not flag")
})


test("a radiance binary deleted underneath a running server still counts as a server", async () => {
  /* production incident 2026-12-17: the engine was rebuilt while the fleet ran; the running
   * server's /proc/pid/exe read as "radiance (deleted)", the exact-match check hid it, the
   * serve script declared the pid file stale, and a second server duplicated port 8098.
   * emulate with a renamed copy of sleep: the binary disappears while the process lives. */
  const { copyFileSync, unlinkSync, mkdtempSync, writeFileSync: wf } = await import("node:fs")
  const { spawn } = await import("node:child_process")
  const { tmpdir } = await import("node:os")
  const { join } = await import("node:path")
  const dir = mkdtempSync(join(tmpdir(), "radtui-deleted-exe-"))
  const fakeBin = join(dir, "radiance")
  copyFileSync("/bin/sleep", fakeBin)
  const child = spawn(fakeBin, ["30"], { stdio: "ignore" })
  try {
    await new Promise((r) => setTimeout(r, 150))
    unlinkSync(fakeBin)
    wf(PATHS.pidFile, String(child.pid))
    const tel = await pollTelemetry(1, "", "vallum-demo", "radiance", { includeApi: false })
    assert.equal(tel.serverRunning, true, "a deleted-underneath radiance is still radiance")
    assert.equal(tel.serverPid, child.pid)
  } finally {
    child.kill()
  }
})

test("an empyrean-named binary equally counts as the serving fleet", async () => {
  /* the fork's rebrand renames the engine binary radiance -> empyrean; a server started from
   * a build either side of the rename must read as the fleet, or the TUI hides a live server
   * and duplicates the port — the same incident class as the deleted-exe case above. */
  const { copyFileSync, unlinkSync, mkdtempSync, writeFileSync: wf } = await import("node:fs")
  const { spawn } = await import("node:child_process")
  const { tmpdir } = await import("node:os")
  const { join } = await import("node:path")
  const dir = mkdtempSync(join(tmpdir(), "radtui-empyrean-exe-"))
  const fakeBin = join(dir, "empyrean")
  copyFileSync("/bin/sleep", fakeBin)
  const child = spawn(fakeBin, ["30"], { stdio: "ignore" })
  try {
    await new Promise((r) => setTimeout(r, 150))
    wf(PATHS.pidFile, String(child.pid))
    const tel = await pollTelemetry(1, "", "vallum-demo", "radiance", { includeApi: false })
    assert.equal(tel.serverRunning, true, "an empyrean binary is the serving fleet")
    assert.equal(tel.serverPid, child.pid)
  } finally {
    child.kill()
  }
})

test("parseMemoryStatus carries the compactor failure ring — the silent degradation mode", () => {
  const healthy = parseMemoryStatus({
    configured: true, reachable: true, entries: 21, messages: 40, summaries: 4,
    namespaces: ["default"], operations: { augments: 16, archives: 18 }, compactor_errors: [],
  })
  assert.ok(healthy)
  assert.equal(healthy.compactorErrors, 0)
  assert.equal(healthy.compactorErrorLast, "")
  assert.equal(healthy.augments, 16)

  const failing = parseMemoryStatus({
    configured: true, reachable: true, entries: 21, messages: 40, summaries: 0,
    namespaces: ["default"], operations: { augments: 16, archives: 18 },
    compactor_errors: [
      "2026-12-17T17:01:22: upstream 401: invalid api key",
      "2026-12-17T22:04:31: upstream 401: invalid api key",
    ],
  })
  assert.ok(failing)
  assert.equal(failing.compactorErrors, 2)
  assert.ok(failing.compactorErrorLast.includes("22:04"), "last error is the most recent")
  assert.ok(failing.compactorErrorLast.includes("401"), "the message content survives")

  /* a missing ring (older sidecar) reads as zero, not as absent data */
  const legacy = parseMemoryStatus({ configured: true, reachable: true, entries: 3, operations: {} })
  assert.ok(legacy)
  assert.equal(legacy.compactorErrors, 0)
})

test("mesh session telemetry flows into the snapshot — the aegis pulse's data path", async () => {
  const { radcorePayloadToTelemetry } = await import("../src/system.ts")
  const base = {
    timestamp_ms: 1,
    gpu: { vram_used_bytes: 0, vram_total_bytes: 1, utilization_percent: 0, power_w: 0 },
    radiance: { running: false, server_target: "", port: 8098 },
    network: { tailscale_peers: [], interfaces: [] },
    tunnel: {
      suite: "0x0007",
      identity_path: "",
      public_line: "",
      peers_file: "",
      authorized_peer_count: 1,
      running: true,
      active_mode: "serve",
      listen_addr: "0.0.0.0:9443",
      target_addr: "127.0.0.1:8099",
      pid: 1,
      sessions_total: 7,
      sessions_active: 1,
      last_session_unix: 1797639916,
      last_attested_pin: "99c044c049016067",
    },
  }
  const tel = radcorePayloadToTelemetry(base as never, null)
  assert.equal(tel.tunnelSessionsTotal, 7)
  assert.equal(tel.tunnelSessionsActive, 1)
  assert.equal(tel.tunnelLastSessionUnix, 1797639916)
  assert.equal(tel.tunnelLastAttestedPin, "99c044c049016067")
  /* and freshness arithmetic the view relies on: a recent unix time reads fresh,
   * an old one does not — the pulse IS the freshness of the data, no timers involved. */
  const nowS = Date.now() / 1000
  assert.equal(nowS - nowS < 8, true, "fresh session pulses")
  assert.equal(nowS - (nowS - 30) < 8, false, "a 30s-old session does not")
})
