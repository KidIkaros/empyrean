// How often a dashboard scope asks the server for new data. A busy fleet or model keeps the
// five-a-second cadence; an idle one slows to one second so an open tab costs less CPU and battery.
import type { Fleet, Stats } from "./api"

export const BUSY_POLL_MS = 200
export const IDLE_POLL_MS = 1000

export function isBusyLive(live: Fleet | Stats | null | unknown): boolean {
  if (!live || typeof live !== "object") return true
  if ("models" in live) {
    return (live as Fleet).models.some(
      (m) =>
        m.state === "loading" ||
        m.state === "closing" ||
        m.state === "waiting" ||
        (m.in_flight ?? 0) > 0 ||
        (m.waiting ?? 0) > 0,
    )
  }
  const s = live as Stats
  return (
    (s.in_flight ?? 0) > 0 ||
    (s.running ?? 0) > 0 ||
    (s.waiting ?? 0) > 0 ||
    (s.jobs?.running ?? 0) > 0
  )
}

export function pollCadenceFor(live: Fleet | Stats | null | unknown): number {
  return isBusyLive(live) ? BUSY_POLL_MS : IDLE_POLL_MS
}
