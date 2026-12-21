import assert from "node:assert/strict"
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"

import {
  buildDownloadPlan,
  buildHfDownloadArgs,
  inspectHfRepo,
  mapHubRows,
  matchRecipeForHfRepo,
  runDownloadAndAutoConvert,
  searchHfModels,
} from "../src/hf.ts"
import type { RecipeItem } from "../src/system.ts"

/* The download pipeline is where operator-facing truth lives: what is convertible,
 * what is not, what the phases report. The stub-hf plane answers every CLI verb with
 * canned truth and simulates payloads on disk — no network, no real hf, no real fleet.
 */

const RECIPES: RecipeItem[] = [
  { name: "gemma4-e4b-bf16-w4a8.recipe", path: "/r/gemma4-e4b-bf16-w4a8.recipe", summary: "" },
  { name: "qwen4-35b-a3b-iq6r-df2.recipe", path: "/r/qwen4-35b-a3b-iq6r-df2.recipe", summary: "" },
  { name: "q38-27b-iq3r.recipe", path: "/r/q38-27b-iq3r.recipe", summary: "" },
  { name: "ling-3.0-tiny-bf16-gguf.recipe", path: "/r/ling-3.0-tiny-bf16-gguf.recipe", summary: "" },
  { name: "minicpm5-2b-iq8r.recipe", path: "/r/minicpm5-2b-iq8r.recipe", summary: "" },
  { name: "calib-gated-recipe", path: "/r/calib-gated-recipe", summary: "", requiresCalib: true },
]

// ---------- matchRecipeForHfRepo: the convertibility truth table ----------

test("rad format needs no recipe and says so", () => {
  const r = matchRecipeForHfRepo("org/inkling-2-mini-iq4r-v4", "inkling", [], "rad", RECIPES)
  assert.equal(r.convertSupported, true)
  assert.equal(r.recipe, "")
  assert.ok(r.note.includes("ready to serve"))
})

test("hy-memory GGUF converts through its dedicated recipe class", () => {
  const r = matchRecipeForHfRepo("org/hy-memory-30b-a3b-gguf", "", [], "gguf", RECIPES)
  assert.equal(r.convertSupported, true)
  assert.ok(r.note.includes("Hy-Memory"))
})

test("ling-3.0 GGUF matches the ling recipe when present", () => {
  const r = matchRecipeForHfRepo("org/ling-3.0-tiny-gguf", "", [], "gguf", RECIPES)
  assert.equal(r.recipe, "ling-3.0-tiny-bf16-gguf.recipe")
  assert.equal(r.convertSupported, true)
})

test("generic GGUF is honestly non-convertible — the rxinfer path", () => {
  const r = matchRecipeForHfRepo("unsloth/qwen3-8b-gguf", "", [], "gguf", RECIPES)
  assert.equal(r.convertSupported, false)
  assert.equal(r.recipe, "(pack-as-is)")
  assert.ok(r.note.includes("NOT convertible"))
})

test("unknown format is honest about the empty listing", () => {
  const r = matchRecipeForHfRepo("org/mystery", "", [], "unknown", RECIPES)
  assert.equal(r.convertSupported, false)
  assert.ok(r.note.includes("No .rad, .safetensors, or .gguf"))
})

test("bitsandbytes quants are refused with the actionable alternative", () => {
  const r = matchRecipeForHfRepo("org/model-bnb-4bit", "", [], "hf", RECIPES)
  assert.equal(r.convertSupported, false)
  assert.ok(r.note.includes("not supported"))
  assert.ok(r.note.includes("BF16"))
  const q = matchRecipeForHfRepo("org/model", "", [], "hf", RECIPES, "bitsandbytes")
  assert.equal(q.convertSupported, false)
})

test("gemma-4-e4b matches its w4a8 recipe", () => {
  const r = matchRecipeForHfRepo("org/gemma-4-e4b", "", [], "hf", RECIPES)
  assert.equal(r.recipe, "gemma4-e4b-bf16-w4a8.recipe")
  assert.equal(r.convertSupported, true)
})

test("qwen4 prefers the df2 recipe over generic qwen4 matching", () => {
  const r = matchRecipeForHfRepo("org/qwen4-35b-a3b", "", [], "hf", RECIPES)
  assert.equal(r.recipe, "qwen4-35b-a3b-iq6r-df2.recipe")
  assert.equal(r.convertSupported, true)
})

test("qwen 3.8 / 27b matches the q38 recipe family", () => {
  const r = matchRecipeForHfRepo("org/qwen3.8-27b", "", [], "hf", RECIPES)
  assert.equal(r.recipe, "q38-27b-iq3r.recipe")
  assert.equal(r.convertSupported, true)
})

test("minicpm matches its recipe family", () => {
  const r = matchRecipeForHfRepo("org/minicpm5-2b", "", [], "hf", RECIPES)
  assert.equal(r.recipe, "minicpm5-2b-iq8r.recipe")
})

test("unknown HF architectures fall to the honest generic pack path", () => {
  const r = matchRecipeForHfRepo("org/exotic-arch-3000", "", [], "hf", RECIPES)
  assert.equal(r.recipe, "(pack-as-is)")
  assert.equal(r.convertSupported, true)
  assert.ok(r.note.includes("pack to .rad"))
})

test("calib-gated recipes are invisible when CALIB is unset", () => {
  const saved = process.env.CALIB
  delete process.env.CALIB
  try {
    // a calib-gated recipe must never be offered — the conversion would fail downstream
    const r = matchRecipeForHfRepo("org/calib-gated-thing", "calib-gated", [], "hf", RECIPES)
    assert.notEqual(r.recipe, "calib-gated-recipe")
  } finally {
    if (saved !== undefined) process.env.CALIB = saved
  }
})

// ---------- mapHubRows: feed classification ----------

test("mapHubRows classifies radiance by library_name, tags, and iqr-family id markers", () => {
  const rows = mapHubRows([
    { id: "a/b", library_name: "empyrean", likes: 1, downloads: 2 },
    { id: "c/tagged", tags: ["empyrean"] },
    { id: "org/inkling-iq8r" },
    { id: "org/model-exl3" },
  ])
  assert.equal(rows.length, 4)
  for (const row of rows) {
    assert.equal(row.isRadiance, true, `${row.id} must classify as radiance`)
    assert.equal(row.formatHint, "rad")
  }
})

test("mapHubRows classifies gguf only when not already radiance", () => {
  const rows = mapHubRows([
    { id: "unsloth/qwen3-gguf", tags: ["gguf"] },
    { id: "empyrean/x-iq8r-gguf" }, // radiance wins over the gguf substring
  ])
  assert.equal(rows[0].isRadiance, false)
  assert.equal(rows[0].formatHint, "gguf")
  assert.equal(rows[1].isRadiance, true)
  assert.equal(rows[1].formatHint, "rad")
})

test("mapHubRows defaults to hf and zero-fills missing counts", () => {
  const rows = mapHubRows([{ id: "org/plain-hf-model" }])
  assert.equal(rows[0].formatHint, "hf")
  assert.equal(rows[0].likes, 0)
  assert.equal(rows[0].downloads, 0)
})

test("mapHubRows drops rows without a usable id instead of inventing one", () => {
  const rows = mapHubRows([{ likes: 5 }, { id: "" }, { modelId: "org/kept" }])
  assert.equal(rows.length, 1)
  assert.equal(rows[0].id, "org/kept")
})

// ---------- inspectHfRepo / searchHfModels through the stub hf plane ----------

test("inspectHfRepo parses the stub plane's expansion into a rad-format inspection", async () => {
  const inspection = await inspectHfRepo("empyrean/inkling-2-mini-iq4r-v4", RECIPES)
  assert.equal(inspection.repoId, "empyrean/inkling-2-mini-iq4r-v4")
  assert.equal(inspection.format, "rad")
  assert.ok(inspection.radFiles.includes("inkling-2-mini-iq4r-v4.rad"))
})

test("searchHfModels falls back to the CLI plane when the network fails", async () => {
  const realFetch = globalThis.fetch
  globalThis.fetch = (() => Promise.reject(new Error("simulated network down"))) as typeof fetch
  try {
    const hits = await searchHfModels("inkling", 5)
    assert.ok(hits.length > 0, "the CLI fallback must produce rows")
    assert.equal(hits[0].id, "empyrean/inkling-2-mini-iq4r-v4")
    assert.equal(hits[0].isRadiance, true)
  } finally {
    globalThis.fetch = realFetch
  }
})

test("searchHfModels CLI fallback respects the limit", async () => {
  const realFetch = globalThis.fetch
  globalThis.fetch = (() => Promise.reject(new Error("down"))) as typeof fetch
  try {
    const hits = await searchHfModels("", 1)
    assert.equal(hits.length, 1)
  } finally {
    globalThis.fetch = realFetch
  }
})

// ---------- runDownloadAndAutoConvert: the orchestration itself ----------

function collectHooks() {
  const phases: string[] = []
  const output: string[] = []
  let done: { ok: boolean; finalRadPath: string; converted: boolean; code: number; message: string } | null = null
  return {
    phases,
    output,
    get done() {
      return done
    },
    hooks: {
      onPhase: (p: string) => phases.push(p),
      onOutput: (l: string) => output.push(l),
      onDone: (r: { ok: boolean; finalRadPath: string; converted: boolean; code: number; message: string }) => {
        done = r
      },
    },
  }
}

function makeInspection(overrides: Record<string, unknown> = {}) {
  return {
    repoId: "empyrean/inkling-2-mini-iq4r-v4",
    format: "rad" as const,
    needsConvert: false,
    convertSupported: true,
    gated: false,
    estimatedBytes: 2400000000,
    modelType: "inkling",
    radFiles: ["inkling-2-mini-iq4r-v4.rad"],
    ggufFiles: [],
    safetensorsCount: 0,
    suggestedFile: "inkling-2-mini-iq4r-v4.rad",
    suggestedRecipe: "",
    formatSummary: "",
    compatNote: "",
    ...overrides,
  }
}

test("dry-run completes without touching disk and explains what would happen", async () => {
  const dir = mkdtempSync(join(tmpdir(), "radtui-hf-"))
  try {
    const inspection = makeInspection()
    const plan = buildDownloadPlan(inspection as never, { destRoot: dir }, RECIPES)
    const c = collectHooks()
    runDownloadAndAutoConvert(plan, { dryRun: true, ...c.hooks })
    await new Promise((r) => setTimeout(r, 600))
    assert.ok(c.done, "dry-run must complete")
    assert.equal(c.done!.ok, true)
    assert.equal(c.done!.converted, false)
    assert.ok(c.done!.message.includes("Dry-run OK"), c.done!.message)
    assert.ok(c.phases.some((p) => p.includes("Dry-run")), `phases: ${c.phases}`)
    assert.ok(c.output.some((l) => l.includes("$ hf download")), "the command line is shown to the operator")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a failing hf download surfaces the exit code honestly, never a silent success", async () => {
  const dir = mkdtempSync(join(tmpdir(), "radtui-hf-"))
  const saved = process.env.RADTUI_STUB_HF_DOWNLOAD_FAIL
  process.env.RADTUI_STUB_HF_DOWNLOAD_FAIL = "1"
  try {
    const inspection = makeInspection()
    const plan = buildDownloadPlan(inspection as never, { destRoot: dir }, RECIPES)
    const c = collectHooks()
    runDownloadAndAutoConvert(plan, { ...c.hooks })
    await new Promise((r) => setTimeout(r, 800))
    assert.ok(c.done, "must complete")
    assert.equal(c.done!.ok, false)
    assert.ok(c.done!.message.includes("exited with code"), c.done!.message)
    assert.ok(!c.done!.message.includes("TypeError"), "raw node errors never reach the operator")
  } finally {
    if (saved === undefined) delete process.env.RADTUI_STUB_HF_DOWNLOAD_FAIL
    else process.env.RADTUI_STUB_HF_DOWNLOAD_FAIL = saved
    rmSync(dir, { recursive: true, force: true })
  }
})

test("raw download without auto-convert lands the payload and says where", async () => {
  const dir = mkdtempSync(join(tmpdir(), "radtui-hf-"))
  try {
    const inspection = makeInspection({
      format: "hf",
      radFiles: [],
      needsConvert: true,
      suggestedFile: "",
    })
    const plan = buildDownloadPlan(inspection as never, { destRoot: dir, autoConvert: false }, RECIPES)
    const c = collectHooks()
    runDownloadAndAutoConvert(plan, { ...c.hooks })
    await new Promise((r) => setTimeout(r, 900))
    assert.ok(c.done, "must complete")
    assert.equal(c.done!.ok, true)
    assert.ok(c.done!.message.includes("convert anytime"), c.done!.message)
    assert.ok(c.done!.message.includes(plan.downloadDir), "the location is the truth the operator needs")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("buildHfDownloadArgs excludes non-safetensors weight formats for hf repos", () => {
  const inspection = makeInspection({ format: "hf", needsConvert: true, radFiles: [] })
  const plan = buildDownloadPlan(inspection as never, {}, RECIPES)
  const args = buildHfDownloadArgs(plan)
  assert.ok(args.includes("download"))
  for (const excluded of ["*.bin", "*.onnx", "*.gguf", "*.msgpack", "*.h5"]) {
    assert.ok(args.includes(excluded), `must exclude ${excluded}`)
  }
  assert.ok(!args.includes("--dry-run"), "dry-run flag only when asked")
})

test("buildHfDownloadArgs names the single file for rad/gguf repos", () => {
  const inspection = makeInspection()
  const plan = buildDownloadPlan(inspection as never, {}, RECIPES)
  const args = buildHfDownloadArgs(plan)
  assert.ok(args.includes("inkling-2-mini-iq4r-v4.rad"), "the selected file is an explicit arg")
})
