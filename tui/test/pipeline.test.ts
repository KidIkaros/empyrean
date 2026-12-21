import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"

import { runDownloadAndAutoConvert, inspectHfRepo } from "../src/hf.ts"
import { discoverRecipes } from "../src/system.ts"
import { DEFAULT_USER_CONFIG } from "../src/config.ts"

/* THE workshop flow, end to end: hf download → container verification → fleet autotune.
 * Every stage speaks to a stub plane (hf CLI, rad-info, rad-autotune), so the orchestration
 * itself is what's under test: phase ordering, failure translation, and the invariant that
 * a failed stage never masquerades as success. */

async function runPipeline(plan: Parameters<typeof runDownloadAndAutoConvert>[0]) {
  const phases: string[] = []
  const lines: string[] = []
  let done: {
    ok: boolean
    finalRadPath: string
    converted: boolean
    code: number
    message: string
  } | null = null
  runDownloadAndAutoConvert(plan, {
    cfg: { ...DEFAULT_USER_CONFIG, apiKey: "" },
    onPhase: (p) => phases.push(p),
    onOutput: (l) => lines.push(l),
    onDone: (r) => {
      done = r
    },
  })
  const deadline = Date.now() + 8000
  while (!done && Date.now() < deadline) await new Promise((r) => setTimeout(r, 30))
  return { phases, lines, done: done! }
}

async function radPlan(dir: string) {
  const recipes = discoverRecipes()
  const ins = await inspectHfRepo("empyrean/inkling-2-mini-iq4r-v4", recipes)
  const file = ins.radFiles[0] ?? "inkling-2-mini-iq4r-v4.rad"
  return {
    inspection: ins,
    selectedFile: file,
    downloadDir: dir,
    outputRadPath: join(dir, "inkling-2-mini-iq4r-v4.rad"),
    recipeName: "",
    recipePath: "",
    setFlags: [],
    maxCtx: 65536,
    autoConvert: true,
  }
}

test("the happy path chains download, verification and autotune into one ready-in-fleet truth", async () => {
  const dir = mkdtempSync(join(tmpdir(), "radtui-pipe-"))
  try {
    const plan = await radPlan(dir)
    // the stub hf must drop the payload where the verifier looks
    const { phases, done } = await runPipeline(plan)
    assert.ok(done, "the pipeline completes")
    assert.ok(done.ok, `happy path must succeed: ${done.message}`)
    assert.ok(done.message.includes("Ready in Fleet"), `the operator hears the outcome, not the mechanics: ${done.message}`)
    assert.ok(phases.some((p) => p.includes("Verifying")), `verification is a named phase: ${phases.join(" | ")}`)
    assert.ok(phases.some((p) => p.includes("tuning") || p.includes("Tuning")), `autotune is a named phase: ${phases.join(" | ")}`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a corrupt container fails verification and never reaches the fleet", async () => {
  const dir = mkdtempSync(join(tmpdir(), "radtui-pipe-"))
  const saved = process.env.RADTUI_STUB_RADINFO_CORRUPT
  process.env.RADTUI_STUB_RADINFO_CORRUPT = "1"
  try {
    const plan = await radPlan(dir)
    const { done } = await runPipeline(plan)
    assert.ok(done, "the pipeline completes")
    assert.equal(done.ok, false, "a corrupt container must not report success")
    assert.ok(done.message.includes("verification"), `the failure stage is named: ${done.message}`)
    assert.ok(!done.message.includes("Ready in Fleet"), "the fleet must never be claimed on a corrupt container")
  } finally {
    if (saved === undefined) delete process.env.RADTUI_STUB_RADINFO_CORRUPT
    else process.env.RADTUI_STUB_RADINFO_CORRUPT = saved
    rmSync(dir, { recursive: true, force: true })
  }
})

test("autotune failure after clean conversion says what converted and what did NOT happen", async () => {
  const dir = mkdtempSync(join(tmpdir(), "radtui-pipe-"))
  const saved = process.env.RADTUI_STUB_AUTOTUNE_FAIL
  process.env.RADTUI_STUB_AUTOTUNE_FAIL = "1"
  try {
    const plan = await radPlan(dir)
    const { done } = await runPipeline(plan)
    assert.ok(done, "the pipeline completes")
    assert.equal(done.ok, false)
    assert.ok(done.message.includes("auto-tune FAILED"), `the stage is honest: ${done.message}`)
    assert.ok(done.message.includes("NOT in the Fleet"), `the operator must never believe a hot-swap happened: ${done.message}`)
    assert.ok(done.message.includes("empyrean autotune"), `the remedy is one command away: ${done.message}`)
  } finally {
    if (saved === undefined) delete process.env.RADTUI_STUB_AUTOTUNE_FAIL
    else process.env.RADTUI_STUB_AUTOTUNE_FAIL = saved
    rmSync(dir, { recursive: true, force: true })
  }
})
