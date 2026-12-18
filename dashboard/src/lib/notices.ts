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

/* Loading-since timestamps, observed by the diff: how long each model has been loading,
 * for "loading 23s (last load took 8.5s)". Observed, not engine-reported — honest to ~2s
 * of poll cadence. */
const loadingSince = new Map<string, number>()
export function loadElapsed(id: string): number | null {
  const at = loadingSince.get(id)
  return at ? (Date.now() - at) / 1000 : null
}

let prevStates: Record<string, string> | null = null
let wired = false

function diff(fleetModels: FleetModel[]) {
  const now: Record<string, string> = {}
  for (const m of fleetModels) {
    now[m.id] = m.state
    if (m.state === "loading") { if (!loadingSince.has(m.id)) loadingSince.set(m.id, Date.now()) }
    else loadingSince.delete(m.id)
  }
  if (prevStates) {
    for (const m of fleetModels) {
      const was = prevStates[m.id]
      if (was === "loading" && m.state === "resident")
        add(`${m.id} loaded${m.load_seconds ? " in " + m.load_seconds.toFixed(0) + "s" : ""}`, "good")
      if (was === "loading" && m.state === "failed")
        add(`${m.id} failed to start${m.error ? " — " + m.error.slice(0, 90) : ""}`, "bad")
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
