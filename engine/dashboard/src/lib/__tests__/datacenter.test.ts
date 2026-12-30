import { describe, expect, it } from "vitest"
import { advisorHints, cacheReusePct, compactTokens, eventLine, historyDays, meaningfulEvents, neuronChannelsCsv, weightedDecodeTps } from "../datacenter"
import type { ModelProfile } from "../profile"
import type { TelemetryModelRow } from "../settings"

const row = (over: Partial<TelemetryModelRow>): TelemetryModelRow => ({
  id: "m", requests: 0, output_tokens: 0, avg_decode_tps: 0, p50_decode_tps: 0, p95_decode_tps: 0,
  avg_ttft_s: 0, avg_cache_hit_pct: 0, avg_ctx_util_pct: 0, max_ctx_tokens: 0,
  avg_draft_accept_pct: 0, avg_exp_hit_pct: 0, loads: 0, avg_load_s: 0, failures: 0,
  ...over,
})

describe("datacenter helpers", () => {
  it("formats large token counts briefly", () => {
    expect(compactTokens(0)).toBe("0")
    expect(compactTokens(9_412)).toBe("9,412")
    expect(compactTokens(402_340_883)).toBe("402M")
    expect(compactTokens(5_458_249)).toBe("5.46M")
    expect(compactTokens(1_250_000_000)).toBe("1.25B")
    expect(compactTokens(undefined)).toBe("–")
  })

  it("computes cache reuse and history span safely", () => {
    expect(cacheReusePct({ total_prompt_tokens: 402_340_883, total_cached_tokens: 347_331_312 })).toBeCloseTo(86.33, 1)
    expect(cacheReusePct({ total_prompt_tokens: 0, total_cached_tokens: 10 })).toBe(0)
    expect(cacheReusePct({ total_prompt_tokens: 10, total_cached_tokens: 20 })).toBe(100)
    expect(historyDays({ first_ts: 100, last_ts: 100 + 86400 * 2.5 })).toBeCloseTo(2.5)
    expect(historyDays({ first_ts: 0, last_ts: 0 })).toBe(0)
  })

  it("weights average speed by requests", () => {
    const rows = [
      row({ id: "fast", requests: 10, avg_decode_tps: 100 }),
      row({ id: "slow", requests: 30, avg_decode_tps: 40 }),
      row({ id: "unused", requests: 0, avg_decode_tps: 500 }),
    ]
    expect(weightedDecodeTps(rows)).toBeCloseTo(55)
    expect(weightedDecodeTps([])).toBeNull()
  })

  it("turns measured runs into one prioritized optimizer hint per model", () => {
    const hints = advisorHints([
      row({ id: "broken", requests: 20, loads: 2, failures: 3, avg_cache_hit_pct: 5, avg_ttft_s: 20 }),
      row({ id: "slow-cache", requests: 10, loads: 1, failures: 0, avg_cache_hit_pct: 12, avg_ttft_s: 2, avg_load_s: 45 }),
      row({ id: "steady", requests: 50, loads: 1, failures: 0, avg_cache_hit_pct: 80, avg_ttft_s: 0.4, avg_load_s: 2 }),
      row({ id: "draft", requests: 10, avg_draft_accept_pct: 20, avg_cache_hit_pct: 50 }),
    ])
    expect(hints.map((h) => h.modelId)).toEqual(["broken", "slow-cache", "draft"])
    expect(hints[0]).toMatchObject({ modelId: "broken", action: "tune", tone: "warn", title: "3 failed starts" })
    expect(hints[1]).toMatchObject({ modelId: "slow-cache", action: "reuse", title: "Low cache reuse" })
    expect(hints[2]).toMatchObject({ modelId: "draft", action: "tune", title: "Low draft acceptance" })
  })

  it("caps failed-start hints and does not offer tuning when no load succeeded", () => {
    const hints = advisorHints([
      row({ id: "f1", failures: 1, loads: 1 }),
      row({ id: "f2", failures: 2, loads: 1 }),
      row({ id: "f3", failures: 3, loads: 0 }),
      row({ id: "cache", requests: 10, avg_cache_hit_pct: 5 }),
    ])
    expect(hints.map((h) => h.modelId)).toEqual(["f3", "f2", "cache"])
    expect(hints[0]).toMatchObject({ action: "keep", category: "failures", detail: expect.stringContaining("No loads have succeeded yet") })
    expect(hints[1]).toMatchObject({ action: "tune", category: "failures" })
    expect(hints[2]).toMatchObject({ action: "reuse", category: "cache" })
  })

  it("uses saved model profiles for context and KV-cache advice", () => {
    const profile = (over: Partial<ModelProfile> = {}): ModelProfile => ({
      capturedAt: 1, arch: "nanbeige", quant: "", layers: 22, width: 3072, vocab: 166144,
      maxContext: 131072, maxSeqs: 2, ops: 484, weights: 332, weightBytes: 5_850_000_000,
      arenaBytes: 346_000_000, hostArenaBytes: 0, scratchBytes: 16_000_000, kvBytes: 9_580_000_000,
      drafter: { name: "dflash2", depth: 7 }, families: [], libraries: [],
      weightTiers: { onCard: 2_000_000_000, host: 2_000_000_000, drive: 0 }, notes: [],
      ...over,
    })
    const hints = advisorHints(
      [
        row({ id: "cache-heavy", requests: 10, max_ctx_tokens: 16_900, avg_cache_hit_pct: 80, avg_ttft_s: 1 }),
        row({ id: "draft", requests: 10, avg_draft_accept_pct: 20, avg_cache_hit_pct: 80 }),
      ],
      { "cache-heavy": profile(), draft: profile({ maxContext: 8192, kvBytes: null, drafter: { name: "mtp", depth: 3 } }) },
    )
    const kv = hints.find((h) => h.modelId === "cache-heavy")!
    expect(kv).toMatchObject({ category: "memory", action: "settings", title: "KV cache takes most of the card" })
    expect(kv.detail).toContain("KV cache reserves")
    const draft = hints.find((h) => h.modelId === "draft")!
    expect(draft).toMatchObject({ category: "draft", action: "tune" })
    expect(draft.detail).toContain("by mtp (depth 3)")
  })

  it("suggests a lower context ceiling when peak use is far below it", () => {
    const hints = advisorHints([
      row({ id: "long", requests: 5, max_ctx_tokens: 2000, avg_cache_hit_pct: 80, avg_ttft_s: 0.5, avg_decode_tps: 50, p95_decode_tps: 50, avg_load_s: 5, loads: 1 }),
    ], {
      long: {
        capturedAt: 1, arch: "m", quant: "", layers: 1, width: 1, vocab: 1, maxContext: 131072, maxSeqs: 1,
        ops: 1, weights: 1, weightBytes: 1, arenaBytes: 0, hostArenaBytes: 0, scratchBytes: 0, kvBytes: null,
        drafter: null, families: [], libraries: [], weightTiers: null, notes: [],
      },
    })
    expect(hints).toHaveLength(1)
    expect(hints[0]).toMatchObject({ modelId: "long", category: "context", action: "settings", title: "Context ceiling far above your use" })
    expect(hints[0].detail).toContain("2,000 tokens")
    expect(hints[0].detail).toContain("131,072")
  })

  it("exports neuron channels as CSV", () => {
    const csv = neuronChannelsCsv({
      available: true, dim: 4, samples: 2, l2_norm_mean: 1, l2_norm_min: 1, l2_norm_max: 1,
      effective_rank_pr: 1, anisotropy_mean_norm: 1, outlier_ratio: 1,
      top_variance_channels: [{ channel: 7, mean: 0.5, std: 0.25, abs_max: 1.5, active_rate: 0.75 }],
      last_active_channels: [],
    })
    expect(csv).toBe("channel,mean,std,abs_max,active_rate\n7,0.500000,0.250000,1.500000,0.7500\n")
  })

  it("filters heartbeats and describes useful events", () => {
    const events = [
      { type: "heartbeat", iso: "2026-12-30T01:00:00Z" },
      { type: "model_lifecycle", model: "lfm3", from: "loading", to: "resident", load_s: 8.58, iso: "2026-12-30T01:01:00Z" },
      { type: "model_lifecycle", model: "bad", to: "failed", error: "OOM", iso: "2026-12-30T01:02:00Z" },
      { type: "feedback", tag: "great", note: "Handled a full repo review", iso: "2026-12-30T01:03:00Z" },
    ]
    const useful = meaningfulEvents(events)
    expect(useful).toHaveLength(3)
    expect(eventLine(useful[0])).toEqual({ title: "lfm3 loaded", detail: "Ready in 8.6 s", tone: "ok" })
    expect(eventLine(useful[1])).toEqual({ title: "bad failed to load", detail: "OOM", tone: "bad" })
    expect(eventLine(useful[2])).toEqual({ title: "Note: great", detail: "Handled a full repo review", tone: "muted" })
  })
})
