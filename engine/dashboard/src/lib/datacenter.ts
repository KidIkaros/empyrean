// Pure helpers for the Data Center: turn the engine's local telemetry summary into plain
// numbers and readable events. No network, no UI, easy to test.
import type { NeuronLensStats } from "./api"
import type { ModelProfile } from "./profile"
import { fBytes, fNum } from "./format"
import type { TelemetryEvent, TelemetryModelRow, TelemetrySummary } from "./settings"

export function compactTokens(n: number | null | undefined): string {
  if (typeof n !== "number" || !Number.isFinite(n) || n < 0) return "–"
  const trim = (v: number) => (v >= 100 ? v.toFixed(0) : v >= 10 ? v.toFixed(1) : v.toFixed(2))
  if (n >= 1e9) return trim(n / 1e9) + "B"
  if (n >= 1e6) return trim(n / 1e6) + "M"
  if (n >= 1e4) return Math.round(n / 1e3) + "k"
  return Math.round(n).toLocaleString("en-US")
}

export function cacheReusePct(w: Pick<TelemetrySummary["window"], "total_prompt_tokens" | "total_cached_tokens">): number {
  if (!(w.total_prompt_tokens > 0)) return 0
  return Math.max(0, Math.min(100, (w.total_cached_tokens / w.total_prompt_tokens) * 100))
}

export function historyDays(w: Pick<TelemetrySummary["window"], "first_ts" | "last_ts">): number {
  if (!(w.first_ts > 0) || !(w.last_ts > w.first_ts)) return 0
  return (w.last_ts - w.first_ts) / 86400
}

/** Request-weighted average decode speed. Slow models with few requests count less. */
export function weightedDecodeTps(models: TelemetryModelRow[]): number | null {
  let speed = 0
  let requests = 0
  for (const m of models) {
    if (!(m.requests > 0) || !(m.avg_decode_tps > 0)) continue
    speed += m.avg_decode_tps * m.requests
    requests += m.requests
  }
  return requests > 0 ? speed / requests : null
}

/** Recent events without the heartbeat noise that fills most of the tail. */
export function meaningfulEvents(events: TelemetryEvent[], limit = 8): TelemetryEvent[] {
  return events.filter((e) => e.type && e.type !== "heartbeat").slice(0, limit)
}

export interface EventLine {
  title: string
  detail: string
  tone: "ok" | "warn" | "bad" | "muted"
}

type EventExtra = TelemetryEvent & { version?: string; gpu_name?: string; load_s?: number; prompt_tokens?: number; output_tokens?: number }

export function eventLine(event: TelemetryEvent): EventLine {
  const e = event as EventExtra
  switch (e.type) {
    case "model_lifecycle": {
      const model = e.model || "Model"
      if (e.to === "resident") {
        return {
          title: `${model} loaded`,
          detail: typeof e.load_s === "number" && e.load_s > 0 ? `Ready in ${e.load_s.toFixed(1)} s` : "Ready to serve",
          tone: "ok",
        }
      }
      if (e.to === "failed") {
        return { title: `${model} failed to load`, detail: e.error || "No reason was given", tone: "bad" }
      }
      return { title: `${model} changed state`, detail: `${e.from || "?"} → ${e.to || "?"}`, tone: "muted" }
    }
    case "session_start":
      return { title: "Server session started", detail: [e.version ? `v${e.version}` : "", e.gpu_name || ""].filter(Boolean).join(" · "), tone: "muted" }
    case "request":
      return {
        title: "Request completed",
        detail: [e.model || "", typeof e.output_tokens === "number" && e.output_tokens > 0 ? `${Math.round(e.output_tokens).toLocaleString("en-US")} tokens` : ""].filter(Boolean).join(" · "),
        tone: "ok",
      }
    case "setting_change":
      return { title: "Setting changed", detail: e.model || e.note || "", tone: "muted" }
    case "feedback":
      return { title: `Note: ${e.tag || e.rating || "feedback"}`, detail: e.note || "", tone: "muted" }
    default:
      return { title: (e.type || "Event").replace(/_/g, " "), detail: e.model || e.error || "", tone: "muted" }
  }
}

export interface AdvisorHint {
  modelId: string
  title: string
  detail: string
  tone: "warn" | "info"
  action: "tune" | "reuse" | "keep" | "settings"
  category: "failures" | "cache" | "ttft" | "draft" | "speed" | "loads" | "context" | "memory"
}

const num1 = (v: number) => (Number.isInteger(v) ? String(v) : v.toFixed(1))

/** Post-run suggestions from measured history and captured model profiles. Each model gets its most important hint. */
export function advisorHints(models: TelemetryModelRow[], profiles: Record<string, ModelProfile> = {}, limit = 4): AdvisorHint[] {
  const ranked: Array<{ hint: AdvisorHint; score: number; requests: number }> = []
  for (const m of models) {
    const candidates: Array<{ hint: AdvisorHint; score: number }> = []
    const p = profiles[m.id]
    if (m.failures > 0) {
      const canTune = m.loads > 0
      candidates.push({
        score: 100 + m.failures,
        hint: {
          modelId: m.id, category: "failures", tone: "warn", action: canTune ? "tune" : "keep",
          title: `${m.failures} failed start${m.failures === 1 ? "" : "s"}`,
          detail: canTune
            ? `${m.loads} load${m.loads === 1 ? "" : "s"} succeeded. Run auto-tune to find a safer fit, or review the failure log first.`
            : "No loads have succeeded yet. Check the failure log and model settings before you tune.",
        },
      })
    }
    if (m.requests >= 5 && m.avg_cache_hit_pct < 25) {
      candidates.push({
        score: 70,
        hint: {
          modelId: m.id, category: "cache", tone: "info", action: "reuse",
          title: "Low cache reuse",
          detail: `${m.avg_cache_hit_pct.toFixed(1)}% of prompt tokens came from cache across ${m.requests} requests. Keep the model loaded and continue the same chat to reuse prompt work.`,
        },
      })
    }
    if (m.requests >= 1 && m.avg_ttft_s >= 8) {
      candidates.push({
        score: 60,
        hint: {
          modelId: m.id, category: "ttft", tone: "info", action: "tune",
          title: "Slow first token",
          detail: `The first token takes ${num1(m.avg_ttft_s)} s on average. Auto-tune can look for faster settings on this machine.`,
        },
      })
    }
    if (m.avg_draft_accept_pct > 0 && m.avg_draft_accept_pct < 40) {
      const d = p?.drafter
      const by = d?.name ? ` by ${d.name}${d.depth != null ? ` (depth ${d.depth})` : ""}` : ""
      candidates.push({
        score: 55,
        hint: {
          modelId: m.id, category: "draft", tone: "info", action: "tune",
          title: "Low draft acceptance",
          detail: `Only ${num1(m.avg_draft_accept_pct)}% of draft tokens were accepted${by}. Auto-tune can choose better speculation settings.`,
        },
      })
    }
    if (p && m.requests >= 3) {
      const kv = p.kvBytes ?? 0
      const onCard = (p.weightTiers?.onCard ?? p.weightBytes ?? 0) + (p.arenaBytes ?? 0) + (p.scratchBytes ?? 0) + kv
      if (kv > 0 && onCard > 0 && kv / onCard >= 0.5) {
        candidates.push({
          score: 50,
          hint: {
            modelId: m.id, category: "memory", tone: "info", action: "settings",
            title: "KV cache takes most of the card",
            detail: `KV cache reserves ${fBytes(kv)} of ${fBytes(onCard)} on the card (${Math.round((100 * kv) / onCard)}%). A smaller kv-cache-dtype in Settings can free card memory; check answer quality after the change.`,
          },
        })
      }
      if (p.maxContext && p.maxContext >= 32768 && m.max_ctx_tokens > 0 && p.maxContext >= m.max_ctx_tokens * 4) {
        candidates.push({
          score: 35,
          hint: {
            modelId: m.id, category: "context", tone: "info", action: "settings",
            title: "Context ceiling far above your use",
            detail: `Peak context is ${fNum(m.max_ctx_tokens)} tokens against a ${fNum(p.maxContext)} ceiling. The KV cache reserves room for the full ceiling. Lower max-model-len in Settings if you never need prompts that long.`,
          },
        })
      }
    }
    if (m.avg_decode_tps > 0 && m.p95_decode_tps > m.avg_decode_tps * 1.35) {
      candidates.push({
        score: 45,
        hint: {
          modelId: m.id, category: "speed", tone: "info", action: "tune",
          title: "Speed varies between runs",
          detail: `Average ${num1(m.avg_decode_tps)} tok/s, p95 ${num1(m.p95_decode_tps)} tok/s. Auto-tune can lock in the faster settings.`,
        },
      })
    }
    if (m.loads > 0 && m.avg_load_s >= 30) {
      candidates.push({
        score: 40,
        hint: {
          modelId: m.id, category: "loads", tone: "info", action: "keep",
          title: "Slow model loads",
          detail: `${m.loads} load${m.loads === 1 ? "" : "s"} averaged ${num1(m.avg_load_s)} s. Keep this model warm and avoid switching while you work.`,
        },
      })
    }
    if (candidates.length === 0) continue
    candidates.sort((a, b) => b.score - a.score)
    ranked.push({ ...candidates[0], requests: m.requests })
  }
  ranked.sort((a, b) => b.score - a.score || b.requests - a.requests || a.hint.modelId.localeCompare(b.hint.modelId))
  // Failed starts matter, but two cards are enough. Leave room for speed and cache advice.
  const picked: typeof ranked = []
  let failures = 0
  for (const item of ranked) {
    if (item.hint.category === "failures") {
      if (failures >= 2) continue
      failures++
    }
    picked.push(item)
    if (picked.length >= limit) break
  }
  return picked.map((r) => r.hint)
}

/** Channel table as CSV for use in notebooks or dataset analysis. */
export function neuronChannelsCsv(lens: NeuronLensStats): string {
  const rows = lens.top_variance_channels.map((ch) => [ch.channel, ch.mean.toFixed(6), ch.std.toFixed(6), ch.abs_max.toFixed(6), ch.active_rate.toFixed(4)].join(","))
  return "channel,mean,std,abs_max,active_rate\n" + (rows.length ? rows.join("\n") + "\n" : "")
}
