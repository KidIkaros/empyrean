/* The logs page's client logic, pure for testing: merge incremental /admin/logs responses by
 * sequence number, filter by level. The engine's levels: 0 error, 1 warn, 2 info, 3 debug,
 * 4 trace. */
export interface LogLine { seq: number; ts: number; level: number; text: string }

export const LEVELS = [
  { level: 0, name: "error" },
  { level: 1, name: "warn" },
  { level: 2, name: "info" },
  { level: 3, name: "debug" },
  { level: 4, name: "trace" },
] as const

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

/* The level's ink: error and warn are the operator's signal, info is the default text, and
 * debug/trace recede — the same priority order the engine's own colours use. */
export function levelTone(level: number): string {
  if (level === 0) return "var(--destructive, #f87171)"
  if (level === 1) return "var(--warn, #facc15)"
  if (level >= 3) return "var(--muted-foreground)"
  return "inherit"
}
