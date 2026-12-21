import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"

import { runRadConvert } from "../src/system.ts"

/* The conversion runner is a spawn-orchestration contract: output must flow to the
 * operator, success chains into rad-info verification, and failure must surface the
 * binary's own diagnosis line — never a bare exit code. The stub binaries write real
 * output containers, so the verification chain executes honestly. */

function collect() {
  const lines: string[] = []
  let code: number | null = null
  return {
    lines,
    get code() {
      return code
    },
    onOutput: (l: string) => lines.push(l),
    onDone: (c: number) => {
      code = c
    },
  }
}

async function waitDone(c: ReturnType<typeof collect>, ms = 3000): Promise<void> {
  const deadline = Date.now() + ms
  while (c.code === null && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 30))
  }
}

test("a successful conversion chains into rad-info verification with the container's own facts", async () => {
  const dir = mkdtempSync(join(tmpdir(), "radtui-convert-"))
  const out = join(dir, "model-x.rad")
  const c = collect()
  runRadConvert(
    { sourcePath: "/models/x.safetensors", outputPath: out, recipePath: "", maxCtx: 65536 },
    c.onOutput,
    c.onDone,
  )
  await waitDone(c)
  assert.equal(c.code, 0, `conversion must succeed against the stub plane, output: ${c.lines.join(" | ")}`)
  assert.ok(c.lines.some((l) => l.includes("rad-info verification")), `the verification phase is visible:\n${c.lines.join(" | ")}`)
  assert.ok(c.lines.some((l) => l.includes("RAD2")), `the container's structural facts reach the operator:\n${c.lines.join(" | ")}`)
  assert.ok(c.lines.some((l) => l.includes("inkling2")), "the architecture fact rides along")
  rmSync(dir, { recursive: true, force: true })
})

test("a failed conversion surfaces the binary's own diagnosis — never a bare exit code", async () => {
  const dir = mkdtempSync(join(tmpdir(), "radtui-convert-"))
  const saved = process.env.RADTUI_STUB_CONVERT_FAIL
  process.env.RADTUI_STUB_CONVERT_FAIL = "1"
  try {
    const c = collect()
    runRadConvert(
      { sourcePath: "/models/x.safetensors", outputPath: join(dir, "model-x.rad"), recipePath: "", maxCtx: 65536 },
      c.onOutput,
      c.onDone,
    )
    await waitDone(c)
    assert.equal(c.code, 1)
    assert.ok(
      c.lines.some((l) => l.includes("holds codes as f16")),
      `the f16/bf16 diagnosis is the actionable truth the operator needs:\n${c.lines.join(" | ")}`,
    )
  } finally {
    if (saved === undefined) delete process.env.RADTUI_STUB_CONVERT_FAIL
    else process.env.RADTUI_STUB_CONVERT_FAIL = saved
    rmSync(dir, { recursive: true, force: true })
  }
})

test("conversion output lines stream to the operator as they arrive", async () => {
  const dir = mkdtempSync(join(tmpdir(), "radtui-convert-"))
  const c = collect()
  runRadConvert(
    { sourcePath: "/x", outputPath: join(dir, "m.rad"), recipePath: "", maxCtx: 4096 },
    c.onOutput,
    c.onDone,
  )
  await waitDone(c)
  assert.ok(c.lines.some((l) => l.includes("conversion complete")), "the binary's progress output is not swallowed")
  rmSync(dir, { recursive: true, force: true })
})
