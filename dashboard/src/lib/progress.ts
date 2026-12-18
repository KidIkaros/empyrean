/* The loading badge's text, derived pure from what the fleet reports. The engine's phases are
 * the honest verbs — preparing (contexts, vocabulary), reading (container bytes, the long one),
 * starting (device bring-up) — and the byte counts turn the read into a real percentage. */
export interface LoadProgressLike { phase?: string; read_bytes?: number; total_bytes?: number }

export function loadingText(doing: string | undefined, lp: LoadProgressLike | undefined): string {
  if (lp?.phase) {
    if (lp.phase === "reading" && lp.read_bytes != null && lp.total_bytes != null && lp.total_bytes > 0) {
      const pct = Math.min(100, Math.floor((100 * lp.read_bytes) / lp.total_bytes))
      return `reading ${pct}%`
    }
    if (lp.phase === "preparing" || lp.phase === "starting" || lp.phase === "reading") return lp.phase
  }
  return doing || "loading"
}
