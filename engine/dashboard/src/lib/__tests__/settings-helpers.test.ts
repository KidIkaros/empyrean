import { describe, expect, it } from "vitest"
import {
  clampNum,
  diffModelDraft,
  formatMib,
  formatTelemetryDigest,
  minutesToTtlString,
  modelToDraft,
  ttlStringToMinutes,
  type ModelSettings,
  type TelemetrySummary,
} from "../settings"

const baseModel: ModelSettings = {
  id: "qwen4-35b-a3b-disciplined-i4r",
  max_model_len: 196608,
  max_num_seqs: 1,
  gpu_memory_mib: 0,
  host_pool_mib: 9216,
  prefix_cache_mib: 1536,
  kv_cache_dtype: "i8",
  placement: "expert_tiered",
  num_speculative_tokens: -1,
  expert_pin_top: 0.38,
  temp: 0.7,
  top_p: 0.95,
  top_k: 0,
  reasoning_effort: "",
}

describe("settings helpers", () => {
  it("clamps invalid or out-of-range numbers", () => {
    expect(clampNum(NaN, 0, 10)).toBe(0)
    expect(clampNum(-5, 0, 10)).toBe(0)
    expect(clampNum(25, 0, 10)).toBe(10)
    expect(clampNum(4.5, 0, 10)).toBe(4.5)
  })

  it("diffs only changed model slider fields", () => {
    const draft = modelToDraft(baseModel)
    expect(diffModelDraft(baseModel, draft)).toEqual({})
    draft.max_model_len = 131072
    draft.temp = 0.25
    draft.expert_pin_top = 0.44
    expect(diffModelDraft(baseModel, draft)).toEqual({
      max_model_len: 131072,
      temp: 0.25,
      expert_pin_top: 0.44,
    })
  })

  it("converts TTL strings and minutes cleanly", () => {
    expect(ttlStringToMinutes("0")).toBe(0)
    expect(ttlStringToMinutes("30m")).toBe(30)
    expect(ttlStringToMinutes("2h")).toBe(120)
    expect(minutesToTtlString(0)).toBe("0")
    expect(minutesToTtlString(45)).toBe("45m")
    expect(minutesToTtlString(120)).toBe("2h")
  })

  it("formats MiB values with zero label", () => {
    expect(formatMib(0)).toBe("Auto")
    expect(formatMib(0, "Off")).toBe("Off")
    expect(formatMib(512)).toBe("512 MiB")
    expect(formatMib(8192)).toBe("8 GiB (8192 MiB)")
  })

  it("formats alpha telemetry digest text", () => {
    const s: TelemetrySummary = {
      config: {
        enabled: true,
        tester_id: "alpha-01",
        sample_interval_s: 60,
        dir: "/tmp/t",
        path: "/tmp/t/alpha-events.jsonl",
        events: 10,
        bytes: 1200,
        rotated_files: 0,
        privacy: "local-only, no prompts or keys",
      },
      window: {
        first_ts: 1,
        last_ts: 2,
        sessions: 1,
        total_events: 10,
        requests: 3,
        total_prompt_tokens: 1000,
        total_output_tokens: 450,
        total_cached_tokens: 200,
        loads: 1,
        failures: 0,
        setting_changes: 2,
        feedback_count: 1,
      },
      models: [
        {
          id: "qwen4-35b-a3b-disciplined-i4r",
          requests: 3,
          output_tokens: 450,
          avg_decode_tps: 88.2,
          p50_decode_tps: 90.0,
          p95_decode_tps: 91.7,
          avg_ttft_s: 0.25,
          avg_cache_hit_pct: 20,
          avg_ctx_util_pct: 12,
          max_ctx_tokens: 24000,
          avg_draft_accept_pct: 62,
          avg_exp_hit_pct: 84,
          loads: 1,
          avg_load_s: 71.5,
          failures: 0,
        },
      ],
      recent_errors: [],
      recent_feedback: [{ tag: "great", model: "qwen4-35b-a3b-disciplined-i4r", note: "192K feels awesome" }],
      recent_events: [],
    }
    const text = formatTelemetryDigest(s)
    expect(text).toContain("tester=alpha-01 (ON)")
    expect(text).toContain("qwen4-35b-a3b-disciplined-i4r")
    expect(text).toContain("192K feels awesome")
  })
})
