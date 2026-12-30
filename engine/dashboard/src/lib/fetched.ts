// A body asked for when a view opens, and again every `refreshMs` while the view stays open and
// the tab is visible. Kept per path, so coming back to a view shows the last answer at once.
// Repeated failures back off exponentially instead of polling a down server at full rate.
import { useEffect, useState } from "react"
import { api } from "./api"

const cache = new Map<string, unknown>()
const MAX_BACKOFF_MS = 60000

/** Exponential retry delay: baseMs, baseMs*2, baseMs*4, ... capped at max(baseMs, 60s). */
export function pollBackoff(baseMs: number, failures: number): number {
  if (baseMs <= 0) return 0
  return Math.min(baseMs * 2 ** Math.min(failures, 6), Math.max(baseMs, MAX_BACKOFF_MS))
}

export function useFetched<T>(
  path: string | null,
  refreshMs = 0,
): { data: T | null; error: string | null; stale: boolean } {
  const [, bump] = useState(0)
  const [error, setError] = useState<string | null>(null)
  const [stale, setStale] = useState(false)
  useEffect(() => {
    if (!path) return
    let alive = true
    let timer: number | undefined
    let failures = 0
    const schedule = (ms: number) => {
      if (!refreshMs) return
      window.clearTimeout(timer)
      timer = window.setTimeout(load, ms)
    }
    const load = () => {
      if (document.hidden) { schedule(refreshMs); return }
      api<T>(path).then((d) => {
        if (!alive) return
        cache.set(path, d)
        setError(null)
        setStale(false)
        failures = 0
        bump((n) => n + 1)
        schedule(refreshMs)
      }).catch((e: unknown) => {
        if (!alive) return
        setError(e instanceof Error ? e.message : String(e))
        setStale(true)
        ++failures
        schedule(pollBackoff(refreshMs, failures))
      })
    }
    load()
    return () => { alive = false; window.clearTimeout(timer) }
  }, [path, refreshMs])
  return {
    data: path ? ((cache.get(path) as T | undefined) ?? null) : null,
    error,
    stale,
  }
}
