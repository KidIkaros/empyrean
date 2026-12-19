import { test } from "node:test"
import assert from "node:assert/strict"
import {
  bestPerKey,
  buildSubmission,
  isDegenerateCompletion,
  contentId,
  fetchBoard,
  keyOf,
  privacyScan,
  surpassCheck,
  SURPASS_NOISE_FLOOR,
  type BoardReport,
} from "../src/leaderboard.ts"

function report(over: Partial<BoardReport> = {}): BoardReport {
  return {
    schema: "empyrean-leaderboard/v1",
    id: "abcdef0123456789",
    key: { gpu_arch: "gfx1200", model: "qwen3.8-27b-iq3r-s-v4" },
    config: { ctx: 65536, kv_dtype: "i4r", speculative: null, extras: {} },
    metrics: {
      decode_tok_s: { median: 80.4, samples: [63.8, 77.8, 83.0, 93.9] },
      correctness: { gate: "pass" },
    },
    environment: { gpu_model: "AMD Radeon RX 9060 XT" },
    attribution: { handle: "someone", submitted_at: "2026-12-14" },
    ...over,
  } as BoardReport
}

test("derivation picks the best of same-key reports and the key is arch::model", () => {
  const slow = report({ id: "0000000000000001", metrics: { decode_tok_s: { median: 60, samples: [60, 60] }, correctness: { gate: "pass" } } })
  const fast = report({ id: "0000000000000002" }) // 80.4
  const board = bestPerKey([slow, fast])
  const entry = board.get(keyOf("gfx1200", "qwen3.8-27b-iq3r-s-v4"))
  assert.equal(entry?.best.id, "0000000000000002")
  assert.equal(entry?.count, 2)
})

test("correctness-fail reports never enter the derivation — fast-but-wrong is not fast", () => {
  const wrongFast = report({
    id: "0000000000000003",
    metrics: { decode_tok_s: { median: 500, samples: [500, 500] }, correctness: { gate: "fail" } },
  })
  const honest = report({ id: "0000000000000004" })
  const board = bestPerKey([wrongFast, honest])
  const entry = board.get(keyOf("gfx1200", "qwen3.8-27b-iq3r-s-v4"))
  assert.equal(entry?.best.metrics.decode_tok_s.median, 80.4, "the 500 tok/s fail-gated report must not win")
  assert.equal(entry?.count, 1)
})

test("surpass requires beating the noise floor — jitter never prompts", () => {
  const board = bestPerKey([report()])
  const justBelow = surpassCheck(board, { arch: "gfx1200", model: "qwen3.8-27b-iq3r-s-v4", decodeMedian: 80.4 * (1 + SURPASS_NOISE_FLOOR) - 0.1 })
  assert.equal(justBelow.kind, "below")
  const clearlyAbove = surpassCheck(board, { arch: "gfx1200", model: "qwen3.8-27b-iq3r-s-v4", decodeMedian: 80.4 * (1 + SURPASS_NOISE_FLOOR) + 1 })
  assert.equal(clearlyAbove.kind, "surpass")
  if (clearlyAbove.kind === "surpass") assert.ok(clearlyAbove.deltaPct > SURPASS_NOISE_FLOOR * 100)
})

test("an unmeasured arch×model key is a first-measurement opportunity, not a surpass", () => {
  const board = bestPerKey([report()])
  const verdict = surpassCheck(board, { arch: "gfx1103", model: "qwen3.8-27b-iq3r-s-v4", decodeMedian: 50 })
  assert.equal(verdict.kind, "new-key", "strix halo measuring qwen38 for the first time is a contribution regardless of speed")
})

test("null and zero measurements never prompt", () => {
  const board = bestPerKey([report()])
  assert.equal(surpassCheck(board, null).kind, "no-measurement")
  assert.equal(surpassCheck(board, { arch: "gfx1200", model: "x", decodeMedian: 0 }).kind, "no-measurement")
})

test("privacy scan catches the shapes that fail the project", () => {
  const dirty = {
    a: "/home/mo/.local/share/models",
    nested: { b: ["fine", "192.168.1.5"], c: "100.64.1.2 tailnet" },
  }
  const errs = privacyScan(dirty)
  assert.equal(errs.length, 3)
  assert.ok(errs.some((e) => e.includes("home path")))
  assert.ok(errs.some((e) => e.includes("IP address")))
  assert.ok(errs.some((e) => e.includes("tailnet")))
  assert.deepEqual(privacyScan({ clean: "AMD Radeon RX 9060 XT", arch: "gfx1200" }), [])
})

test("buildSubmission produces a minimized valid-shape report with correct median", () => {
  const { report: r, privacyProblems } = buildSubmission({
    arch: "gfx1200",
    model: "qwen3.8-27b-iq3r-s-v4",
    gpuModel: "AMD Radeon RX 9060 XT",
    ctx: 65536,
    kvDtype: "i4r",
    decode: [63.8, 77.8, 83.0, 93.9],
    handle: "tester",
  })
  assert.deepEqual(privacyProblems, [])
  assert.equal(r.metrics.decode_tok_s.median, 80.4, "median of even-count series averages the middle pair")
  assert.equal(r.schema, "empyrean-leaderboard/v1")
  assert.match(r.id, /^[0-9a-f]{16}$/)
  assert.equal(r.config.speculative, null)
  /* the minimized contract: exactly these keys, nothing else — a submission must
   * not carry whatever extra facts the host happened to know */
  assert.deepEqual(Object.keys(r.environment).sort(), ["gpu_model"])
})

test("contentId is stable across key insertion order — canonicalization is real", () => {
  const a = contentId({ x: 1, nested: { b: 2, a: 1 } })
  const b = contentId({ nested: { a: 1, b: 2 }, x: 1 })
  assert.equal(a, b)
  const different = contentId({ x: 2, nested: { b: 2, a: 1 } })
  assert.notEqual(a, different)
})

test("fetchBoard degrades to empty offline and tolerates malformed entries", async () => {
  const offline = await fetchBoard((() => Promise.reject(new Error("no network"))) as never)
  assert.deepEqual(offline, [])

  const mixedListing = [
    { name: "good.json", download_url: "https://x/good.json" },
    { name: "broken.json", download_url: "https://x/broken.json" },
    { name: "notjson.txt", download_url: "https://x/n.txt" },
  ]
  const fakeFetch = (async (url: string) => {
    if (url.includes("api.github.com")) return { ok: true, json: async () => mixedListing }
    if (url.includes("broken")) return { ok: true, json: async () => ({ schema: "wrong" }) }
    return { ok: true, json: async () => report() }
  }) as never
  const reports = await fetchBoard(fakeFetch)
  assert.equal(reports.length, 1, "one valid entry survives broken siblings and non-json files")
})

/* the degeneration screen: pathology detection, not prose judgment */
test("isDegenerateCompletion catches word-loop collapse", () => {
  const looped = Array(40).fill("the").join(" ")
  assert.equal(isDegenerateCompletion(looped), true)
})

test("isDegenerateCompletion catches character collapse", () => {
  assert.equal(isDegenerateCompletion("a".repeat(200)), true)
  assert.equal(isDegenerateCompletion("-".repeat(150)), true)
})

test("isDegenerateCompletion passes healthy prose — even repetitive-structure prose", () => {
  const healthy = "Trees transport water through xylem vessels. Photosynthesis occurs in the leaves. Ring formation records each year of growth, and the cambium layer produces new cells as the seasons turn from spring into summer and back again."
  assert.equal(isDegenerateCompletion(healthy), false)
})

test("isDegenerateCompletion passes short content — the screen only judges evidence it has", () => {
  assert.equal(isDegenerateCompletion("the the the"), false)
  assert.equal(isDegenerateCompletion(""), false)
})

test("isDegenerateCompletion passes lists and structured output with repeated keywords", () => {
  const structured = Array.from({ length: 25 }, (_, i) => `step ${i}: check the configuration`).join("\n")
  assert.equal(isDegenerateCompletion(structured), false)
})
