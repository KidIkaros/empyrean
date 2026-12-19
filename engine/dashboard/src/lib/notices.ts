/* Transient operator feedback: the closure the load flow was missing. The fleet scope is
 * diffed on every poll; a model crossing loading→resident announces itself with the time
 * it took, loading→failed announces the failure, and a model in loading exposes how long
 * it has been at it beside what its last load cost — the hung-vs-progressing distinction
 * a bare color cannot make. */
import { useSyncExternalStore } from "react"
import { fleet } from "./store"
import type { FleetModel } from "./api"

export interface Notice { id: number; text: string; tone: "good" | "bad"; at: number }

const subs = new Set<() => void>()
let notices: Notice[] = []
let nextId = 1
const TTL_MS = 6000

function emit() { subs.forEach((f) => f()) }

function add(text: string, tone: Notice["tone"]) {
  const id = nextId++
  notices = [...notices.slice(-4), { id, text, tone, at: Date.now() }]
  emit()
  window.setTimeout(() => {
    notices = notices.filter((n) => n.id !== id)
    emit()
  }, TTL_MS)
}

export function useNotices(): Notice[] {
  return useSyncExternalStore((f) => { subs.add(f); return () => { subs.delete(f) } }, () => notices)
}

/* The state crossings between two fleet snapshots, pure: loading→resident is a completion,
 * loading→failed a failure. Everything else is noise the operator already sees. */
export interface Crossing { kind: "loaded" | "failed"; id: string; loadSeconds?: number; error?: string }
export function crossings(prev: Record<string, string>, models: FleetModel[]): Crossing[] {
  const out: Crossing[] = []
  for (const m of models) {
    if (prev[m.id] !== "loading") continue
    if (m.state === "resident") out.push({ kind: "loaded", id: m.id, loadSeconds: m.load_seconds })
    if (m.state === "failed") out.push({ kind: "failed", id: m.id, error: m.error })
  }
  return out
}

/* Loading-since timestamps: how long each model has been loading, for the badge's
 * "loading 23s". Observed, not engine-reported — honest to the poll cadence. Pure but
 * stateful, so the clock is injectable in tests. */
export class LoadingClock {
  private since = new Map<string, number>()
  update(models: FleetModel[], now: number) {
    for (const m of models) {
      if (m.state === "loading") { if (!this.since.has(m.id)) this.since.set(m.id, now) }
      else this.since.delete(m.id)
    }
  }
  elapsed(id: string, now: number): number | null {
    const at = this.since.get(id)
    return at != null ? (now - at) / 1000 : null
  }
}

const clock = new LoadingClock()
export function loadElapsed(id: string): number | null {
  return clock.elapsed(id, Date.now())
}

let prevStates: Record<string, string> | null = null
let wired = false

function diff(fleetModels: FleetModel[]) {
  const now: Record<string, string> = {}
  for (const m of fleetModels) now[m.id] = m.state
  clock.update(fleetModels, Date.now())
  if (prevStates) {
    for (const c of crossings(prevStates, fleetModels)) {
      if (c.kind === "loaded")
        add(`${c.id} loaded${c.loadSeconds ? " in " + c.loadSeconds.toFixed(0) + "s" : ""}`, "good")
      else add(`${c.id} failed to start${c.error ? " — " + c.error.slice(0, 90) : ""}`, "bad")
    }
  }
  prevStates = now
}

export function wireNotices() {
  if (wired) return
  wired = true
  let lastVersion = -1
  setInterval(() => {
    if (fleet.version !== lastVersion && fleet.live?.models) {
      lastVersion = fleet.version
      diff(fleet.live.models)
    }
  }, 500)
}
