import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"

process.env.RADTUI_RADCORE_BIN = join(import.meta.dirname, "fixtures", "stub-radcore")

import {
  allowVallumPeerPin,
  fetchVallumTunnelStatus,
  runRadcorePreflight,
  runRadcoreScan,
  runRadcoreTelemetry,
  startRadcoreWatch,
  stopVallumTunnelDaemon,
} from "../src/radcore.ts"

/* The radcore wrappers are the mesh binary's only contract — argument shape, key
 * hygiene, fail-null behavior. The stub plane records argv AND whether the key
 * traveled in the environment: the security invariant (never in argv) is pinned,
 * not just asserted in review. RADTUI_RADCORE_BIN is set by the npm test env. */

function stubLog(): string[] {
  const dir = mkdtempSync(join(tmpdir(), "radtui-radcore-"))
  return [join(dir, "radcore.log")]
}

async function withStubLog<T>(logPath: string, fn: () => Promise<T>): Promise<T> {
  const saved = process.env.RADTUI_STUB_LOG
  process.env.RADTUI_STUB_LOG = logPath
  try {
    return await fn()
  } finally {
    if (saved === undefined) delete process.env.RADTUI_STUB_LOG
    else process.env.RADTUI_STUB_LOG = saved
  }
}

function readLogLines(logPath: string): string[] {
  try {
    return readFileSync(logPath, "utf8").split("\n").filter(Boolean)
  } catch {
    return []
  }
}

test("telemetry parses the stub payload and never puts the key in argv", async () => {
  const [log] = stubLog()
  await withStubLog(log, async () => {
    const payload = await runRadcoreTelemetry(8098, "secret-test-key")
    assert.ok(payload, "payload must parse")
    assert.equal(payload.radiance?.pid, 4242)
  })
  const lines = readLogLines(log)
  const argvLine = lines.find((l) => l.startsWith("argv: telemetry"))
  assert.ok(argvLine, `telemetry invocation logged: ${lines.join(" | ")}`)
  assert.ok(!argvLine.includes("secret-test-key"), "KEY MUST NEVER TRAVEL IN ARGV")
  assert.ok(lines.includes("env-key: present"), "the key travels in the environment")
  assert.ok(argvLine.includes("--port 8098"), "the port is wired")
  rmSync(join(log, ".."), { recursive: true, force: true })
})

test("telemetry without a key carries none — the absence is honest too", async () => {
  const [log] = stubLog()
  await withStubLog(log, async () => {
    await runRadcoreTelemetry(8098, "")
  })
  const lines = readLogLines(log)
  assert.ok(lines.includes("env-key: absent"), `got: ${lines.join(" | ")}`)
  rmSync(join(log, ".."), { recursive: true, force: true })
})

test("scan forwards extra roots as repeated --root flags", async () => {
  const [log] = stubLog()
  await withStubLog(log, async () => {
    const res = await runRadcoreScan(["/mnt/models", "/mnt/usb"])
    assert.ok(res)
  })
  const argvLine = readLogLines(log).find((l) => l.startsWith("argv: scan"))
  assert.ok(argvLine)
  assert.equal((argvLine.match(/--root/g) || []).length, 2, "each root becomes its own flag")
  assert.ok(argvLine.includes("/mnt/models") && argvLine.includes("/mnt/usb"))
  rmSync(join(log, ".."), { recursive: true, force: true })
})

test("preflight constructs the conversion-proof argument shape", async () => {
  const [log] = stubLog()
  await withStubLog(log, async () => {
    const res = await runRadcorePreflight({
      sourcePath: "/models/x.safetensors",
      recipePath: "/recipes/qwen4.recipe",
      maxCtx: 131072,
      setFlags: ["kv-cache-dtype i8", "parallel 2"],
      quantFlags: ["iq6r"],
    })
    assert.ok(res)
    assert.equal(res.ok, true)
  })
  const argvLine = readLogLines(log).find((l) => l.startsWith("argv: preflight"))
  assert.ok(argvLine)
  assert.ok(argvLine.includes("--max-ctx 131072"))
  assert.ok(argvLine.includes("--recipe /recipes/qwen4.recipe"))
  assert.equal((argvLine.match(/--set/g) || []).length, 2, "each set flag forwarded")
  assert.ok(argvLine.includes("--quant iq6r"))
  rmSync(join(log, ".."), { recursive: true, force: true })
})

test("watch spawns with the passive flag only when asked and streams payload lines", async () => {
  const [log] = stubLog()
  await withStubLog(log, async () => {
    const payloads: unknown[] = []
    const handle = startRadcoreWatch({ port: 8098, passive: true, apiKey: "watch-key" }, (p) => payloads.push(p))
    assert.ok(handle, "watch handle must exist against the stub plane")
    await new Promise((r) => setTimeout(r, 700))
    assert.ok(payloads.length > 0, "the line-delimited payload stream is consumed")
    handle?.stop()
  })
  const argvLine = readLogLines(log).find((l) => l.startsWith("argv: watch"))
  assert.ok(argvLine)
  assert.ok(argvLine.includes("--passive"), "passive mode reaches the binary")
  assert.ok(!argvLine.includes("watch-key"), "watch key never in argv either")
  rmSync(join(log, ".."), { recursive: true, force: true })
})

test("active watch omits the passive flag", async () => {
  const [log] = stubLog()
  await withStubLog(log, async () => {
    const handle = startRadcoreWatch({ port: 8098 }, () => {})
    await new Promise((r) => setTimeout(r, 300))
    handle?.stop()
  })
  const argvLine = readLogLines(log).find((l) => l.startsWith("argv: watch"))
  assert.ok(argvLine)
  assert.ok(!argvLine.includes("--passive"))
  rmSync(join(log, ".."), { recursive: true, force: true })
})

test("tunnel status parses the pin and peer count", async () => {
  const status = await fetchVallumTunnelStatus()
  assert.ok(status)
  assert.ok(status.public_line?.startsWith("vallum1:0007:"), `the pin line is the identity: ${status.public_line}`)
  assert.equal(status.authorized_peer_count, 1)
})

test("tunnel allow forwards the pin verbatim as one argv element", async () => {
  const [log] = stubLog()
  await withStubLog(log, async () => {
    const res = await allowVallumPeerPin("  vallum1:0007:abc123  ")
    assert.equal(res.ok, true)
  })
  const argvLine = readLogLines(log).find((l) => l.startsWith("argv: tunnel allow"))
  assert.ok(argvLine)
  assert.ok(argvLine.includes("vallum1:0007:abc123"), "trimmed pin forwarded")
  assert.ok(!argvLine.includes("  vallum1"), "surrounding whitespace never reaches the wire")
  rmSync(join(log, ".."), { recursive: true, force: true })
})

test("tunnel stop reports the binary's own message", async () => {
  const res = await stopVallumTunnelDaemon()
  assert.equal(res.ok, true)
})
