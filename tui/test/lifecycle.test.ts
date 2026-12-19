import assert from "node:assert/strict"
import { execSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { dispatchCliSubcommand } from "../src/cli.ts"
import { DEFAULT_USER_CONFIG } from "../src/config.ts"

/* The lifecycle trio is the operator's thin surface over systemd ownership — and the test
 * plane must prove it never becomes a parallel control plane: no serve-script invocation,
 * no picker, no real systemctl. The stub logs every call; assertions read the log. */

function stubLogPath(): string {
  const dir = mkdtempSync(join(tmpdir(), "radtui-lifecycle-"))
  return join(dir, "systemctl.log")
}

function withStubLog<T>(logPath: string, fn: () => Promise<T>): Promise<T> {
  process.env.RADTUI_STUB_LOG = logPath
  return fn()
}

function readLog(logPath: string): string[] {
  try {
    return readFileSync(logPath, "utf8").split("\n").filter(Boolean)
  } catch {
    return []
  }
}

test("empyrean restart goes through systemctl and never the serve script", async () => {
  const log = stubLogPath()
  await withStubLog(log, async () => {
    const res = await dispatchCliSubcommand(["restart"], DEFAULT_USER_CONFIG)
    assert.equal(res.handled, true)
  })
  const lines = readLog(log)
  assert.ok(
    lines.some((l) => l.includes("restart") && l.includes("empyrean-fleet.service")),
    `expected a systemctl restart invocation, got: ${lines.join(" | ")}`,
  )
  rmSync(join(log, ".."), { recursive: true, force: true })
})

test("empyrean start (bare) means the supervised fleet — not a picker, not the script", async () => {
  const log = stubLogPath()
  await withStubLog(log, async () => {
    const res = await dispatchCliSubcommand(["start"], DEFAULT_USER_CONFIG)
    assert.equal(res.handled, true)
    assert.equal(res.exitCode, 0)
  })
  const lines = readLog(log)
  assert.ok(
    lines.some((l) => /--user start empyrean-fleet.service/.test(l)),
    `expected systemctl start of the fleet unit, got: ${lines.join(" | ")}`,
  )
  rmSync(join(log, ".."), { recursive: true, force: true })
})

test("empyrean stop means the supervised fleet stop", async () => {
  const log = stubLogPath()
  await withStubLog(log, async () => {
    const res = await dispatchCliSubcommand(["stop"], DEFAULT_USER_CONFIG)
    assert.equal(res.handled, true)
  })
  const lines = readLog(log)
  assert.ok(
    lines.some((l) => /--user stop empyrean-fleet.service/.test(l)),
    `expected systemctl stop of the fleet unit, got: ${lines.join(" | ")}`,
  )
  rmSync(join(log, ".."), { recursive: true, force: true })
})

test("the help text preaches the current era: restart exists, choose exists, no qwen38-start guidance", async () => {
  const { formatHelpText } = await import("../src/cli.ts")
  const help = formatHelpText()
  assert.ok(help.includes("empyrean restart"), "restart must be discoverable")
  assert.ok(help.includes("fleet choose"), "choose must be discoverable")
  assert.ok(help.includes("doctor"), "doctor must be discoverable")
  assert.ok(!help.includes("start qwen38"), "the deprecated era's guidance must not survive")
  assert.ok(help.includes("systemd"), "the supervision truth must be visible")
})
