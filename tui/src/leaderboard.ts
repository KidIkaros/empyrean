/* leaderboard — the community measurement board, client side.
 *
 * The board lives in the public empyrean-leaderboard repo: append-only measurement
 * reports, the best-per-key derived never asserted. This module is the pure logic:
 * fetch and degrade offline, derive, compare with a noise floor, and build
 * privacy-minimized submissions. The privacy minimization is a TESTED CONTRACT —
 * a submission carrying a path, username, hostname, or address fails the project.
 */

import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"

export interface Series {
  median: number
  samples: number[]
  at_positions?: number[]
}

export interface BoardReport {
  schema: string
  id: string
  key: { gpu_arch: string; model: string }
  config: {
    ctx: number
    kv_dtype: string
    speculative: { draft?: string; tokens?: number } | null
    extras: Record<string, string | number | boolean>
  }
  metrics: {
    decode_tok_s: Series
    prefill_tok_s?: Series
    ttft_ms?: Series
    vram_peak_gib?: number
    load_s?: number
    correctness: { gate: "pass" | "fail"; detail?: string }
  }
  environment: {
    gpu_model: string
    vram_total_gib?: number
    rocm_version?: string
    driver?: string
    cpu?: string
    ram_gib?: number
    engine?: string
    harness?: string
  }
  methodology?: { warmup_runs?: number; notes?: string }
  attribution: { handle: string; submitted_at: string; confirmations?: number }
}

export const BOARD_RAW_BASE = "https://raw.githubusercontent.com/KidIkaros/empyrean-leaderboard/main"
export const BOARD_API = "https://api.github.com/repos/KidIkaros/empyrean-leaderboard/contents/reports"

/* a local measurement must beat the standing best by more than this fraction
 * before we call it a surpass — decode jitter on a quiet box is already ~1-2%,
 * and a board that prompts on noise trains dismissal. */
export const SURPASS_NOISE_FLOOR = 0.03

export function keyOf(arch: string, model: string): string {
  return `${arch}::${model}`
}

/* ---- derivation: the best per key, mirroring tools/derive_table.py ---- */

export function bestPerKey(reports: BoardReport[]): Map<string, { best: BoardReport; count: number; handles: Set<string> }> {
  const groups = new Map<string, BoardReport[]>()
  for (const r of reports) {
    if (r.metrics?.correctness?.gate !== "pass") continue
    const k = keyOf(r.key.gpu_arch, r.key.model)
    const arr = groups.get(k) ?? []
    arr.push(r)
    groups.set(k, arr)
  }
  const out = new Map<string, { best: BoardReport; count: number; handles: Set<string> }>()
  for (const [k, rs] of groups) {
    const best = rs.reduce((a, b) => (a.metrics.decode_tok_s.median >= b.metrics.decode_tok_s.median ? a : b))
    out.set(k, { best, count: rs.length, handles: new Set(rs.map((r) => r.attribution.handle)) })
  }
  return out
}

/* ---- surpass detection ---- */

export type SurpassVerdict =
  | { kind: "surpass"; deltaPct: number; standing: number; measured: number; key: string }
  | { kind: "new-key"; key: string; measured: number }
  | { kind: "below"; standing: number; measured: number; key: string }
  | { kind: "no-measurement" }

export function surpassCheck(
  board: Map<string, { best: BoardReport; count: number }>,
  measurement: { arch: string; model: string; decodeMedian: number } | null,
): SurpassVerdict {
  if (!measurement || !(measurement.decodeMedian > 0)) return { kind: "no-measurement" }
  const k = keyOf(measurement.arch, measurement.model)
  const entry = board.get(k)
  if (!entry) return { kind: "new-key", key: k, measured: measurement.decodeMedian }
  const standing = entry.best.metrics.decode_tok_s.median
  const measured = measurement.decodeMedian
  if (measured > standing * (1 + SURPASS_NOISE_FLOOR)) {
    return { kind: "surpass", deltaPct: ((measured - standing) / standing) * 100, standing, measured, key: k }
  }
  return { kind: "below", standing, measured, key: k }
}

/* ---- arch detection: rocminfo is authority, sysfs pci is not arch-aware ---- */

export function probeGfxArch(): string | null {
  try {
    const out = execFileSync("rocminfo", [], { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"] })
    const m = out.match(/Name:\s+(gfx[0-9a-z]+)/)
    if (m) return m[1]
  } catch { /* no rocminfo — docker-path machines may lack host rocm */ }
  try {
    const out = execFileSync("/opt/rocm/bin/rocminfo", [], { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"] })
    const m = out.match(/Name:\s+(gfx[0-9a-z]+)/)
    if (m) return m[1]
  } catch { /* absent */ }
  return null
}

/* ---- privacy: the client-side mirror of the repo validator ---- */

/* most-specific first, first match wins per string — a tailnet address is
 * reported as a tailnet address, not also as a generic ip. the python
 * validator in the data repo mirrors this exactly. */
const PRIVACY_PATTERNS: Array<[RegExp, string]> = [
  [/100\.\d{1,3}\.\d{1,3}\.\d{1,3}/, "tailnet address"],
  [/\/home\/[^\s"']+/, "absolute home path"],
  [/\/Users\/[^\s"']+/, "macos home path"],
  [/\/(media|mnt)\/[^\s"']+/, "mount path"],
  [/\b(?:\d{1,3}\.){3}\d{1,3}\b/, "IP address literal"],
]

export function privacyScan(report: unknown): string[] {
  const errs: string[] = []
  const walk = (obj: unknown, path: string): void => {
    if (typeof obj === "string") {
      for (const [re, what] of PRIVACY_PATTERNS) {
        if (re.test(obj)) {
          errs.push(`${what} at ${path}`)
          break
        }
      }
    } else if (Array.isArray(obj)) {
      obj.forEach((v, i) => walk(v, `${path}[${i}]`))
    } else if (obj && typeof obj === "object") {
      for (const [k, v] of Object.entries(obj)) walk(v, path ? `${path}.${k}` : k)
    }
  }
  walk(report, "")
  return errs
}

/* ---- submission construction: minimized by construction, verified by scan ---- */

export function contentId(core: unknown): string {
  /* json.stringify key order is insertion order, so the id needs deep
   * canonicalization — re-serialize through a sorting walker. */
  const sortDeep = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(sortDeep)
    if (v && typeof v === "object") {
      return Object.fromEntries(Object.entries(v as object).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, x]) => [k, sortDeep(x)]))
    }
    return v
  }
  return createHash("sha256").update(JSON.stringify(sortDeep(core))).digest("hex").slice(0, 16)
}

export function buildSubmission(input: {
  arch: string
  model: string
  gpuModel: string
  vramTotalGiB?: number
  ctx: number
  kvDtype: BoardReport["config"]["kv_dtype"]
  decode: number[]
  ttftMs?: number[]
  vramPeakGiB?: number
  handle: string
  engineLabel?: string
  harnessLabel?: string
  correctnessDetail?: string
  cpu?: string
  ramGiB?: number
  rocmVersion?: string
}): { report: BoardReport; privacyProblems: string[] } {
  const decodeSorted = [...input.decode].sort((a, b) => a - b)
  const n = decodeSorted.length
  const median = n % 2 ? decodeSorted[(n - 1) / 2] : (decodeSorted[n / 2 - 1] + decodeSorted[n / 2]) / 2
  const core = {
    schema: "empyrean-leaderboard/v1" as const,
    key: { gpu_arch: input.arch, model: input.model },
    config: { ctx: input.ctx, kv_dtype: input.kvDtype, speculative: null, extras: {} },
    metrics: {
      decode_tok_s: { median: Math.round(median * 10) / 10, samples: input.decode },
      ...(input.ttftMs?.length ? { ttft_ms: { median: input.ttftMs[0], samples: input.ttftMs } } : {}),
      ...(input.vramPeakGiB ? { vram_peak_gib: input.vramPeakGiB } : {}),
      correctness: { gate: "pass" as const, detail: input.correctnessDetail ?? "UNSPECIFIED GATE — caller must state what actually ran" },
    },
    environment: {
      gpu_model: input.gpuModel,
      ...(input.vramTotalGiB ? { vram_total_gib: input.vramTotalGiB } : {}),
      ...(input.rocmVersion ? { rocm_version: input.rocmVersion } : {}),
      ...(input.cpu ? { cpu: input.cpu } : {}),
      ...(input.ramGiB ? { ram_gib: input.ramGiB } : {}),
      ...(input.engineLabel ? { engine: input.engineLabel } : {}),
      ...(input.harnessLabel ? { harness: input.harnessLabel } : {}),
    },
    methodology: { warmup_runs: 1, notes: "fixed-prompt greedy decode series measured through the live fleet api" },
  }
  const id = contentId(core)
  const report = { ...core, id, attribution: { handle: input.handle, submitted_at: new Date().toISOString().slice(0, 10), confirmations: 0 } } as BoardReport
  return { report, privacyProblems: privacyScan(report) }
}

/* ---- board fetch: degrade to empty offline, never throw into the product ---- */

export async function fetchBoard(fetchImpl: typeof fetch = fetch, apiUrl: string = BOARD_API): Promise<BoardReport[]> {
  try {
    const listing = await fetchImpl(apiUrl, { headers: { accept: "application/vnd.github+json", "user-agent": "empyrean-tui" } })
    if (!listing.ok) return []
    const entries = (await listing.json()) as Array<{ name: string; download_url: string | null }>
    if (!Array.isArray(entries)) return []
    const reports: BoardReport[] = []
    for (const e of entries) {
      if (!e.name?.endsWith(".json") || !e.download_url) continue
      try {
        const r = await fetchImpl(e.download_url)
        if (!r.ok) continue
        const parsed = (await r.json()) as BoardReport
        if (parsed?.schema === "empyrean-leaderboard/v1" && parsed.key && parsed.metrics) reports.push(parsed)
      } catch { /* one malformed entry never sinks the board */ }
    }
    return reports
  } catch {
    return [] // offline is an empty board, not an error — the product never breaks for this
  }
}

/* ---- controlled measurement through the live fleet ----
 * fixed prompt, greedy, fixed length: the one comparison methodology a board can
 * stand on. first run is warmup and dropped. wall-clock tok/s on loopback is
 * honest — server overhead IS the user's lived experience. */

export interface DecodeMeasurement {
  samples: number[]
  ttftMs: number[]
  model: string
  /* the canonical container identity the server actually served — responses echo
   * it even when the request named an alias, which is the only honest key for the
   * board when the caller measured "default" */
  servedModel: string
  /* the degeneration screen: a fast answer from a broken conversion is worthless
   * and must never reach the board. true when any visible completion collapsed
   * into repetition pathology; screenedRuns counts completions that had visible
   * content to screen (reasoning models can absorb the whole budget invisibly). */
  degenerate: boolean
  screenedRuns: number
}

/* repetition pathology detector: conservative on purpose — it exists to catch
 * conversions that decode garbage at speed, never to judge prose style. word
 * dominance catches "the the the the"; char dominance catches "aaaa" / "----". */
export function isDegenerateCompletion(content: string): boolean {
  const words = content.trim().split(/\s+/).filter(Boolean)
  if (words.length >= 20) {
    const freq = new Map<string, number>()
    for (const w of words) freq.set(w, (freq.get(w) ?? 0) + 1)
    const top = Math.max(...freq.values())
    if (top / words.length > 0.6) return true
  }
  const chars = content.replace(/\s/g, "")
  if (chars.length >= 100) {
    const cf = new Map<string, number>()
    for (const c of chars) cf.set(c, (cf.get(c) ?? 0) + 1)
    const top = Math.max(...cf.values())
    if (top / chars.length > 0.7) return true
  }
  return false
}

/* alias resolution: the engine echoes whatever id the request named, so a
 * measurement of "default" must never key the board as "default". the models
 * listing is the authority — aliases carry parent, chains terminate at the
 * canonical container identity. unreachable listing degrades to the unresolved
 * id, which is honest: an unverifiable key is better than a wrong one. */
export async function resolveCanonicalModel(endpoint: string, model: string, apiKey?: string, timeoutMs = 8000): Promise<string> {
  try {
    const headers: Record<string, string> = {}
    if (apiKey) headers.authorization = `Bearer ${apiKey}`
    const res = await fetch(`${endpoint}/v1/models`, { headers, signal: AbortSignal.timeout(timeoutMs) })
    if (!res.ok) return model
    const listing = (await res.json()) as { data?: Array<{ id?: string; parent?: string }> }
    const byId = new Map<string, string | undefined>()
    for (const e of listing.data ?? []) if (e.id) byId.set(e.id, e.parent)
    let cur = model
    const seen = new Set<string>()
    while (byId.get(cur) && !seen.has(cur)) {
      seen.add(cur)
      cur = byId.get(cur) as string
    }
    return cur.replace(/\.rad$/, "")
  } catch {
    return model
  }
}

export async function measureDecodeSeries(input: {
  endpoint: string
  model: string
  apiKey?: string
  runs?: number
  maxTokens?: number
  timeoutMs?: number
}): Promise<DecodeMeasurement | null> {
  const runs = input.runs ?? 4
  const maxTokens = input.maxTokens ?? 128
  const timeoutMs = input.timeoutMs ?? 30000
  const headers: Record<string, string> = { "Content-Type": "application/json" }
  if (input.apiKey) headers.authorization = `Bearer ${input.apiKey}`
  const body = JSON.stringify({
    model: input.model,
    messages: [{ role: "user", content: "Write a careful, detailed explanation of how a tree grows, covering water transport, photosynthesis, and ring formation." }],
    max_tokens: maxTokens,
    temperature: 0,
  })
  const samples: number[] = []
  const ttftMs: number[] = []
  const contents: string[] = []
  let servedModel = input.model
  for (let i = 0; i <= runs; i++) {
    try {
      const started = performance.now()
      const res = await fetch(`${input.endpoint}/v1/chat/completions`, { method: "POST", headers, body, signal: AbortSignal.timeout(timeoutMs) })
      if (!res.ok) return null
      const parsed = await res.json() as { model?: string; usage?: { completion_tokens?: number }; choices?: { message?: { content?: string } }[] }
      if (parsed.model) servedModel = parsed.model.replace(/\.rad$/, "")
      const elapsed = (performance.now() - started) / 1000
      const tokens = parsed.usage?.completion_tokens ?? 0
      /* the completion_tokens counter is the only measurement truth that survives
       * reasoning models: their visible content can be empty while a full budget of
       * reasoning tokens was genuinely decoded. rejecting empty content misreads a
       * perfect measurement as a failure — proven live against production qwen38. */
      if (tokens < maxTokens * 0.5) return samples.length >= 2 ? finish(input, samples, ttftMs, servedModel, contents) : null
      const visible = parsed.choices?.[0]?.message?.content ?? ""
      if (i > 0 && visible.trim()) contents.push(visible)
      if (i > 0) {
        samples.push(Math.round((tokens / elapsed) * 10) / 10)
        /* ttft stays unmeasured: non-streaming calls cannot observe it, and a
         * back-calculated estimate is circular arithmetic, not measurement. */
      }
    } catch {
      return samples.length >= 2 ? finish(input, samples, ttftMs, servedModel, contents) : null
    }
  }
  return samples.length >= 2 ? finish(input, samples, ttftMs, servedModel, contents) : null
}

async function finish(
  input: { endpoint: string; model: string; apiKey?: string },
  samples: number[], ttftMs: number[], servedModel: string, contents: string[],
): Promise<DecodeMeasurement> {
  return {
    samples, ttftMs, model: input.model,
    servedModel: await resolveCanonicalModel(input.endpoint, servedModel, input.apiKey),
    degenerate: contents.some(isDegenerateCompletion),
    screenedRuns: contents.length,
  }
}

/* ---- prompt dedupe: a key asked about stays asked about ---- */

export interface LeaderboardState {
  promptedKeys: string[]
}

export function shouldPrompt(state: LeaderboardState, verdict: SurpassVerdict): boolean {
  if (verdict.kind === "below" || verdict.kind === "no-measurement") return false
  return !state.promptedKeys.includes(verdict.key)
}

export function recordPrompted(state: LeaderboardState, verdict: SurpassVerdict): LeaderboardState {
  if (verdict.kind === "below" || verdict.kind === "no-measurement") return state
  if (state.promptedKeys.includes(verdict.key)) return state
  return { promptedKeys: [...state.promptedKeys, verdict.key] }
}
