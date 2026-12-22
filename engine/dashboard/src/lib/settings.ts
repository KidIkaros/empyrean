// Pure helpers for Empyrean Studio Power-User Settings sliders & Alpha Telemetry formatting.

export type ModelSettings = {
  id: string
  max_model_len: number
  max_num_seqs: number
  gpu_memory_mib: number
  host_pool_mib: number
  prefix_cache_mib: number
  kv_cache_dtype: string
  placement: string
  num_speculative_tokens: number
  expert_pin_top: number
  temp: number | null
  top_p: number | null
  top_k: number | null
  reasoning_effort: string
}

export type ModelDraft = {
  max_model_len: number
  max_num_seqs: number
  gpu_memory_mib: number
  host_pool_mib: number
  prefix_cache_mib: number
  kv_cache_dtype: string
  num_speculative_tokens: number
  expert_pin_top: number
  temp: number
  top_p: number
  top_k: number
  reasoning_effort: string
}

export type TelemetryConfig = {
  enabled: boolean
  tester_id: string
  sample_interval_s: number
  dir: string
  path: string
  events: number
  bytes: number
  rotated_files: number
  privacy: string
}

export type TelemetryModelRow = {
  id: string
  requests: number
  output_tokens: number
  avg_decode_tps: number
  p50_decode_tps: number
  p95_decode_tps: number
  avg_ttft_s: number
  avg_cache_hit_pct: number
  avg_ctx_util_pct: number
  max_ctx_tokens: number
  avg_draft_accept_pct: number
  avg_exp_hit_pct: number
  loads: number
  avg_load_s: number
  failures: number
}

export type TelemetryEvent = {
  ts?: number
  iso?: string
  type?: string
  model?: string
  rating?: string
  tag?: string
  note?: string
  error?: string
  from?: string
  to?: string
}

export type TelemetrySummary = {
  config: TelemetryConfig
  window: {
    first_ts: number
    last_ts: number
    sessions: number
    total_events: number
    requests: number
    total_prompt_tokens: number
    total_output_tokens: number
    total_cached_tokens: number
    loads: number
    failures: number
    setting_changes: number
    feedback_count: number
  }
  models: TelemetryModelRow[]
  recent_errors: TelemetryEvent[]
  recent_feedback: TelemetryEvent[]
  recent_events: TelemetryEvent[]
}

export function clampNum(v: number, min: number, max: number): number {
  if (!Number.isFinite(v)) return min
  return Math.min(max, Math.max(min, v))
}

export function modelToDraft(m: ModelSettings): ModelDraft {
  return {
    max_model_len: m.max_model_len || 65536,
    max_num_seqs: m.max_num_seqs || 1,
    gpu_memory_mib: m.gpu_memory_mib || 0,
    host_pool_mib: m.host_pool_mib || 0,
    prefix_cache_mib: m.prefix_cache_mib || 0,
    kv_cache_dtype: m.kv_cache_dtype || "i8",
    num_speculative_tokens: typeof m.num_speculative_tokens === "number" ? m.num_speculative_tokens : -1,
    expert_pin_top: typeof m.expert_pin_top === "number" ? Number(m.expert_pin_top.toFixed(2)) : 0,
    temp: m.temp != null ? Number(m.temp.toFixed(2)) : 0.7,
    top_p: m.top_p != null ? Number(m.top_p.toFixed(2)) : 0.95,
    top_k: m.top_k != null ? m.top_k : 0,
    reasoning_effort: m.reasoning_effort || "",
  }
}

export function diffModelDraft(base: ModelSettings, draft: ModelDraft): Record<string, unknown> {
  const b = modelToDraft(base)
  const out: Record<string, unknown> = {}
  if (draft.max_model_len !== b.max_model_len) out.max_model_len = Math.round(draft.max_model_len)
  if (draft.max_num_seqs !== b.max_num_seqs) out.max_num_seqs = Math.round(draft.max_num_seqs)
  if (draft.gpu_memory_mib !== b.gpu_memory_mib) out.gpu_memory_mib = Math.round(draft.gpu_memory_mib)
  if (draft.host_pool_mib !== b.host_pool_mib) out.host_pool_mib = Math.round(draft.host_pool_mib)
  if (draft.prefix_cache_mib !== b.prefix_cache_mib) out.prefix_cache_mib = Math.round(draft.prefix_cache_mib)
  if (draft.kv_cache_dtype !== b.kv_cache_dtype) out.kv_cache_dtype = draft.kv_cache_dtype
  if (draft.num_speculative_tokens !== b.num_speculative_tokens) out.num_speculative_tokens = Math.round(draft.num_speculative_tokens)
  if (Math.abs(draft.expert_pin_top - b.expert_pin_top) >= 0.005) out.expert_pin_top = Number(draft.expert_pin_top.toFixed(2))
  if (Math.abs(draft.temp - b.temp) >= 0.005) out.temp = Number(draft.temp.toFixed(2))
  if (Math.abs(draft.top_p - b.top_p) >= 0.005) out.top_p = Number(draft.top_p.toFixed(2))
  if (draft.top_k !== b.top_k) out.top_k = Math.round(draft.top_k)
  if (draft.reasoning_effort !== b.reasoning_effort) out.reasoning_effort = draft.reasoning_effort
  return out
}

export function ttlStringToMinutes(ttl: string): number {
  const s = (ttl || "0").trim()
  if (s === "0" || !s) return 0
  const m = /^(\d+)([smh])$/.exec(s)
  if (!m) return 0
  const n = Number(m[1])
  if (m[2] === "h") return n * 60
  if (m[2] === "m") return n
  return Math.max(0, Math.round(n / 60))
}

export function minutesToTtlString(minutes: number): string {
  const m = Math.max(0, Math.round(minutes))
  if (m === 0) return "0"
  if (m % 60 === 0) return `${m / 60}h`
  return `${m}m`
}

export function formatMib(mib: number, zeroLabel = "Auto"): string {
  if (mib <= 0) return zeroLabel
  if (mib >= 1024) return `${(mib / 1024).toFixed(mib % 1024 === 0 ? 0 : 2)} GiB (${mib} MiB)`
  return `${mib} MiB`
}

export function formatTelemetryDigest(s: TelemetrySummary): string {
  const lines: string[] = [
    `Empyrean Alpha Telemetry — tester=${s.config.tester_id} (${s.config.enabled ? "ON" : "OFF"})`,
    `Window: ${s.window.sessions} sessions · ${s.window.requests} reqs · ${s.window.total_output_tokens} out tok · ${s.window.loads} loads / ${s.window.failures} fails · ${s.window.setting_changes} setting edits · ${s.window.feedback_count} notes`,
  ]
  if (s.models.length > 0) {
    lines.push("", "Models:")
    for (const m of s.models) {
      lines.push(
        `  - ${m.id}: ${m.requests} reqs | avg ${m.avg_decode_tps} / p95 ${m.p95_decode_tps} tok/s | ttft ${m.avg_ttft_s}s | peak ctx ${m.max_ctx_tokens} | draft ${m.avg_draft_accept_pct}% | loads ${m.loads}/${m.failures} fails`,
      )
    }
  }
  if (s.recent_errors.length > 0) {
    lines.push("", "Recent Failures:")
    for (const e of s.recent_errors.slice(0, 5)) {
      lines.push(`  - [${e.iso ?? ""}] ${e.model ?? "?"}: ${e.error ?? "failed"}`)
    }
  }
  if (s.recent_feedback.length > 0) {
    lines.push("", "Recent Feedback Notes:")
    for (const f of s.recent_feedback.slice(0, 5)) {
      lines.push(`  - [${f.tag ?? "note"}]${f.model ? ` ${f.model}:` : ""} ${f.note ?? ""}`)
    }
  }
  return lines.join("\n")
}
