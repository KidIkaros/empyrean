import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"

import { dispatchCliSubcommand } from "../src/cli.ts"
import { DEFAULT_USER_CONFIG } from "../src/config.ts"
import {
  formatPromptList,
  loadDriverPrompts,
  parsePromptPack,
  resolveDriverPrompt,
} from "../src/prompts.ts"

/* The AI driver prompt pack: the CLI must print exactly what docs/AI-PROMPTS.md carries
 * (one source of truth, parsed not duplicated), and `empyrean convert` must forward to the
 * conversion binary the test plane stubs — never the real GPU-touching one. */

async function captureConsole<T>(fn: () => Promise<T>): Promise<{ out: string; err: string; result: T }> {
  const origLog = console.log
  const origErr = console.error
  let out = ""
  let err = ""
  console.log = (...args: unknown[]) => { out += args.join(" ") + "\n" }
  console.error = (...args: unknown[]) => { err += args.join(" ") + "\n" }
  try {
    const result = await fn()
    return { out, err, result }
  } finally {
    console.log = origLog
    console.error = origErr
  }
}

// ---------- pure: the pack parses all six topics out of the shipped document ----------

test("parsePromptPack extracts every fenced prompt with its id and title", () => {
  const markdown = readFileSync(join(import.meta.dirname, "..", "..", "docs", "AI-PROMPTS.md"), "utf8")
  const prompts = parsePromptPack(markdown)
  const ids = prompts.map((p) => p.id).sort()
  assert.deepEqual(ids, ["convert", "driver", "install", "operate", "setup", "tune"])
  for (const p of prompts) {
    assert.ok(p.prompt.length > 400, `${p.id} prompt carries real content`)
    assert.ok(!p.prompt.includes("````"), `${p.id} body must not keep the outer fence`)
    assert.ok(p.title.length > 0)
  }
})

test("parsePromptPack keeps inner triple-backtick code fences intact", () => {
  const markdown = [
    "## 1. Demo (`setup`)",
    "",
    "````markdown",
    "intro line",
    "```sh",
    "empyrean doctor --json",
    "```",
    "outro line",
    "````",
  ].join("\n")
  const [p] = parsePromptPack(markdown)
  assert.ok(p)
  assert.equal(p.id, "setup")
  assert.ok(p.prompt.includes("```sh"), "inner sh fence survives verbatim")
  assert.ok(p.prompt.includes("empyrean doctor --json"))
  assert.ok(p.prompt.includes("outro line"))
})

test("resolveDriverPrompt resolves ids and aliases, never a wrong topic", () => {
  const prompts = parsePromptPack(readFileSync(join(import.meta.dirname, "..", "..", "docs", "AI-PROMPTS.md"), "utf8"))
  assert.equal(resolveDriverPrompt(prompts, "convert")?.id, "convert")
  assert.equal(resolveDriverPrompt(prompts, "onboard")?.id, "install")
  assert.equal(resolveDriverPrompt(prompts, "hillclimb")?.id, "tune")
  assert.equal(resolveDriverPrompt(prompts, "bogus"), null)
})

test("formatPromptList names every topic and the live flag", () => {
  const prompts = parsePromptPack(readFileSync(join(import.meta.dirname, "..", "..", "docs", "AI-PROMPTS.md"), "utf8"))
  const list = formatPromptList(prompts)
  for (const id of ["driver", "setup", "install", "convert", "tune", "operate"]) {
    assert.ok(list.includes(id), `lists ${id}`)
  }
  assert.ok(list.includes("--live"))
})

// ---------- the CLI surface: list, print, json, error honesty ----------

test("empyrean prompt with no topic lists the catalog and exits 0", async () => {
  const { out, result } = await captureConsole(() =>
    dispatchCliSubcommand(["prompt"], { ...DEFAULT_USER_CONFIG, port: 1 }),
  )
  assert.equal(result.exitCode, 0)
  assert.ok(out.includes("driver") && out.includes("convert") && out.includes("operate"), out)
})

test("empyrean prompt convert prints the conversion prompt from the document", async () => {
  const { out, result } = await captureConsole(() =>
    dispatchCliSubcommand(["prompt", "convert"], { ...DEFAULT_USER_CONFIG, port: 1 }),
  )
  assert.equal(result.exitCode, 0)
  assert.ok(out.includes("safetensors"), out.slice(0, 400))
  assert.ok(out.includes("--draft-model"), "the drafter truth must reach the AI")
  assert.ok(out.includes("rad-info"), "the verification chain must reach the AI")
})

test("empyrean prompt by alias prints the same topic as its canonical id", async () => {
  const { out, result } = await captureConsole(() =>
    dispatchCliSubcommand(["prompt", "onboard"], { ...DEFAULT_USER_CONFIG, port: 1 }),
  )
  assert.equal(result.exitCode, 0)
  assert.ok(out.includes("--plan-only"), out.slice(0, 400))
})

test("empyrean prompt bogus exits 1 with the catalog as the remedy", async () => {
  const { out, err, result } = await captureConsole(() =>
    dispatchCliSubcommand(["prompt", "bogus"], { ...DEFAULT_USER_CONFIG, port: 1 }),
  )
  assert.equal(result.exitCode, 1)
  assert.ok(err.includes("bogus"), err)
  assert.ok(out.includes("Topics:"), "the error path teaches the real topics")
})

test("empyrean prompt --json emits a machine-readable catalog", async () => {
  const { out, result } = await captureConsole(() =>
    dispatchCliSubcommand(["prompt", "--json"], { ...DEFAULT_USER_CONFIG, port: 1 }),
  )
  assert.equal(result.exitCode, 0)
  const parsed = JSON.parse(out)
  assert.equal(parsed.source, "docs/AI-PROMPTS.md")
  assert.equal(parsed.topics.length, 6)
  assert.ok(parsed.topics.every((t: { prompt: string }) => t.prompt.length > 400))
})

// ---------- empyrean convert: usage, recipe listing, forwarding through the stub plane ----------

test("empyrean convert with no args prints pipeline usage, exit 0", async () => {
  const { out, result } = await captureConsole(() =>
    dispatchCliSubcommand(["convert"], { ...DEFAULT_USER_CONFIG, port: 1 }),
  )
  assert.equal(result.exitCode, 0)
  assert.ok(out.includes("--list-recipes"), out)
  assert.ok(out.includes("rad-convert"), out)
  assert.ok(out.includes("empyrean add"), "points at the guided path")
})

test("empyrean convert --list-recipes names real stock recipes", async () => {
  const { out, result } = await captureConsole(() =>
    dispatchCliSubcommand(["convert", "--list-recipes"], { ...DEFAULT_USER_CONFIG, port: 1 }),
  )
  assert.equal(result.exitCode, 0)
  assert.ok(out.includes(".recipe"), out.slice(0, 300))
  assert.ok(out.includes("Stock conversion recipes"), out.slice(0, 300))
})

test("empyrean convert forwards args to the rad-convert binary verbatim", async () => {
  const logPath = "/tmp/radtui-test-isolation/prompts-convert.log"
  const outDir = mkdtempSync(join(tmpdir(), "radtui-convert-"))
  const outPath = join(outDir, "out.rad")
  process.env.RADTUI_STUB_LOG = logPath
  try {
    const { result } = await captureConsole(() =>
      dispatchCliSubcommand(["convert", "model.safetensors", "-o", outPath, "--max-seqs", "2"], { ...DEFAULT_USER_CONFIG, port: 1 }),
    )
    assert.equal(result.exitCode, 0)
    const log = readFileSync(logPath, "utf8")
    assert.ok(
      log.includes(`convert model.safetensors -o ${outPath} --max-seqs 2`),
      `the exact argv must reach the binary:\n${log}`,
    )
  } finally {
    delete process.env.RADTUI_STUB_LOG
    rmSync(outDir, { recursive: true, force: true })
  }
})

test("empyrean convert surfaces the binary's failure honestly", async () => {
  const outDir = mkdtempSync(join(tmpdir(), "radtui-convert-"))
  const outPath = join(outDir, "out.rad")
  process.env.RADTUI_STUB_CONVERT_FAIL = "1"
  try {
    const { result } = await captureConsole(() =>
      dispatchCliSubcommand(["convert", "x.safetensors", "-o", outPath], { ...DEFAULT_USER_CONFIG, port: 1 }),
    )
    assert.equal(result.exitCode, 1, "the binary's exit code propagates")
  } finally {
    delete process.env.RADTUI_STUB_CONVERT_FAIL
    rmSync(outDir, { recursive: true, force: true })
  }
})
