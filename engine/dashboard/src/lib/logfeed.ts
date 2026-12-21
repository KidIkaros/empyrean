/* The logs page's client logic, pure for testing: merge incremental /admin/logs responses by
 * sequence number, filter by level/category/model/query, extract diagnostics, and export.
 * The engine's levels: 0 error, 1 warn, 2 info, 3 debug, 4 trace. */
export interface LogLine { seq: number; ts: number; level: number; text: string }

export const LEVELS = [
  { level: 0, name: "error" },
  { level: 1, name: "warn" },
  { level: 2, name: "info" },
  { level: 3, name: "debug" },
  { level: 4, name: "trace" },
] as const

export type LogCategory = "all" | "lifecycle" | "performance" | "memory" | "alerts"

export const CATEGORIES: ReadonlyArray<{ id: LogCategory; label: string }> = [
  { id: "all", label: "All" },
  { id: "lifecycle", label: "Lifecycle" },
  { id: "performance", label: "Perf & VRAM" },
  { id: "memory", label: "Memory & Cache" },
  { id: "alerts", label: "Warnings & Errors" },
]

export interface LogFilter {
  levels: ReadonlySet<number>
  category: LogCategory
  model: string
  query: string
}

export interface LogDiagnostics {
  errors: number
  warnings: number
  idleUnloads: number
  ringGaps: number
  lastLoad: { model: string; seconds: string; vram: string } | null
  prefixCache: string | null
  perfNotes: string[]
}

const MODEL_BRACKET_RE = /^[EWIDT]\[([^\]/]+)/
const MODEL_LIFECYCLE_RE = /\bmodel ([a-zA-Z0-9._-]+):/
const ALERTS_RE = /\b(WARN|FINDINGS|failed|error|OOM|oom|refus)/i
const LIFECYCLE_RE = /\b(loading|loaded on|unloading|unloaded|ready|evict|park|ttl|swapping|serving|cold|started|stopped)\b/i
const MEMORY_RE = /\b(prefix cache|memory sidecar|rad-memory|augment|archive|kv cache|kv_cache)\b/i
const PERF_RE = /\b(vram|host pool|heat engine|mover|promotion|demotion|link-below-max|link-capped|swap-in-use|iommu|tok\/s|prefill|decode|ttft|startup report|expert)\b/i
const IDLE_UNLOAD_RE = /idle for its ttl/i
const LOADED_SUMMARY_RE = /\bmodel ([a-zA-Z0-9._-]+): loaded on card\(s\)[^]*? in ([0-9.]+)\s*s,\s*holding ([0-9.]+\s*[KMGT]?i?B)/i
const PREFIX_CACHE_RE = /prefix cache:\s*(saved [^\n(]+)/i
const REGEX_LITERAL_RE = /^\/(.+)\/([dgimsuvy]*)$/

/* Entries arrive chronologically within every response. Appending means keeping what we have,
 * adding what is genuinely new (a re-poll overlaps), and never reordering. Gaps in seq mean
 * the ring evicted between polls — the line count lost is visible in the gap itself. */
export function mergeLines(have: LogLine[], incoming: LogLine[], cap = 4000): LogLine[] {
  if (incoming.length === 0) return have
  const topSeq = have.length ? have[have.length - 1]!.seq : 0
  const fresh = incoming.filter((l) => l.seq > topSeq)
  if (fresh.length === 0) return have
  /* A defensive reorder guard: if the buffer is empty or the first incoming predates what we
   * hold (fresh reader raced a poller), the incoming window is the truth and replaces. */
  if (have.length === 0) return incoming.slice(-cap)
  const merged = [...have, ...fresh]
  return merged.length > cap ? merged.slice(merged.length - cap) : merged
}

export function visibleLines(lines: LogLine[], levels: ReadonlySet<number>): LogLine[] {
  return lines.filter((l) => levels.has(l.level))
}

export function extractModelTag(text: string): string | null {
  const b = MODEL_BRACKET_RE.exec(text)
  if (b && b[1]) return b[1]
  const m = MODEL_LIFECYCLE_RE.exec(text)
  if (m && m[1]) return m[1]
  return null
}

export function classifyLine(line: LogLine): Exclude<LogCategory, "all">[] {
  const cats: Exclude<LogCategory, "all">[] = []
  if (line.level <= 1 || ALERTS_RE.test(line.text)) cats.push("alerts")
  if (LIFECYCLE_RE.test(line.text)) cats.push("lifecycle")
  if (MEMORY_RE.test(line.text)) cats.push("memory")
  if (PERF_RE.test(line.text)) cats.push("performance")
  return cats
}

export function filterLines(
  lines: LogLine[],
  f: LogFilter,
): { lines: LogLine[]; regexError: string | null } {
  let matcher: ((text: string) => boolean) | null = null
  const q = f.query.trim()
  if (q.length > 0) {
    const lit = REGEX_LITERAL_RE.exec(q)
    if (lit) {
      try {
        const re = new RegExp(lit[1]!, lit[2]!.includes("g") ? lit[2]!.replace(/g/g, "") : lit[2])
        matcher = (text) => re.test(text)
      } catch (err) {
        return {
          lines: [],
          regexError: err instanceof Error ? err.message : "Invalid regular expression",
        }
      }
    } else {
      const needle = q.toLowerCase()
      matcher = (text) => text.toLowerCase().includes(needle)
    }
  }

  const out = lines.filter((l) => {
    if (!f.levels.has(l.level)) return false
    if (f.category !== "all" && !classifyLine(l).includes(f.category)) return false
    if (f.model !== "all" && extractModelTag(l.text) !== f.model) return false
    if (matcher && !matcher(l.text)) return false
    return true
  })
  return { lines: out, regexError: null }
}

export function extractDiagnostics(lines: LogLine[]): LogDiagnostics {
  let errors = 0
  let warnings = 0
  let idleUnloads = 0
  let ringGaps = 0
  let lastLoad: LogDiagnostics["lastLoad"] = null
  let prefixCache: string | null = null
  const notes = new Set<string>()

  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]!
    if (l.level === 0) errors++
    else if (l.level === 1) warnings++
    if (i > 0 && l.seq > lines[i - 1]!.seq + 1) ringGaps++
    if (IDLE_UNLOAD_RE.test(l.text)) idleUnloads++

    const loaded = LOADED_SUMMARY_RE.exec(l.text)
    if (loaded) {
      lastLoad = { model: loaded[1]!, seconds: loaded[2]!, vram: loaded[3]! }
    }
    const pc = PREFIX_CACHE_RE.exec(l.text)
    if (pc && pc[1]) prefixCache = pc[1].trim()

    if (/swap-in-use/i.test(l.text)) notes.add("Swap in use")
    if (/iommu-translated|DMA-FQ/i.test(l.text)) notes.add("IOMMU translated (DMA-FQ)")
    if (/link-below-max/i.test(l.text)) notes.add("PCIe link below max")
    if (/memory sidecar.*(unreachable|refusing|failed|without a rewritten)/i.test(l.text)) {
      notes.add("Memory sidecar warning")
    }
  }

  return {
    errors,
    warnings,
    idleUnloads,
    ringGaps,
    lastLoad,
    prefixCache,
    perfNotes: [...notes],
  }
}

export function formatLogExport(lines: LogLine[], formatTs: (ts: number) => string): string {
  return lines.map((l) => `${formatTs(l.ts)}  ${l.text}`).join("\n") + (lines.length ? "\n" : "")
}

export function lineRowAccent(line: LogLine): string | undefined {
  if (line.level === 0) return "bg-destructive/10"
  if (IDLE_UNLOAD_RE.test(line.text)) return "bg-amber-500/15"
  if (line.level === 1) return "bg-amber-500/10"
  return undefined
}

/* The level's ink: error and warn are the operator's signal, info is the default text, and
 * debug/trace recede — the same priority order the engine's own colours use. */
export function levelTone(level: number): string {
  if (level === 0) return "var(--destructive, #f87171)"
  if (level === 1) return "var(--warn, #facc15)"
  if (level >= 3) return "var(--muted-foreground)"
  return "inherit"
}
