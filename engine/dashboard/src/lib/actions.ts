// Fleet write operations and their operator-visible bookkeeping. Every action is one POST to the
// model's admin route; load deliberately asks not to wait (?wait=0) because a big model warms for
// tens of seconds and the page learns the outcome from the fleet state it already polls.
//
// Pending: firing the same button twice must not queue two transitions — compute-queue lifecycle
// is the gfx1200 risk unit, and a double-clicked load/unload is exactly the accident class the
// engine's drain logic should never have to absorb. An action reads as pending until the fleet
// reports the model settled into the asked-for state, into another steady state, or a generous
// timeout passes. pin/unpin are synchronous server-side and idempotent, so they track nothing.
//
// Audit: every attempt lands in a session-local log the Settings page shows. It is not durable —
// the server's own log is the durable record — it exists so the operator can answer "what did I
// just do" without opening a terminal.
import { useSyncExternalStore } from "react"
import { api, type FleetModel } from "./api"

export type FleetAction = "load" | "unload" | "park" | "pin" | "unpin" | "choose"

export interface ActionEntry {
  at: number
  model: string
  action: FleetAction
  ok: boolean
  message: string
}

interface Pending {
  action: FleetAction
  at: number
}

const PENDING_TIMEOUT_MS = 120_000
const TARGET: Record<string, string> = { load: "resident", park: "parked", unload: "cold", choose: "resident" }

const pending = new Map<string, Pending>()
const entries: ActionEntry[] = []
const subs = new Set<() => void>()
let version = 0

function bump() {
  ++version
  subs.forEach((f) => f())
}

export const useActionVersion = () =>
  useSyncExternalStore(
    (f: () => void) => { subs.add(f); return () => { subs.delete(f) } },
    () => version,
  )

/** The action in flight for this model, or null once it can no longer be: the fleet shows the
 * target state reached, the model failed (its error is on the row), or a generous timeout passed.
 * The origin state of a transition is itself steady — cold for load, resident for unload — so
 * "reached a steady state" is not a settling signal; only the target and failure are. */
export function pendingActionFor(model: string, m: FleetModel | undefined): FleetAction | null {
  const p = pending.get(model)
  if (!p) return null
  if (Date.now() - p.at > PENDING_TIMEOUT_MS) return null
  if (!m) return p.action
  if (m.doing) return p.action
  const target = TARGET[p.action]
  if (target && m.state === target) return null
  if (m.state === "failed") return null
  return p.action
}

export function actionLog(): readonly ActionEntry[] {
  return entries
}

function record(entry: ActionEntry) {
  entries.push(entry)
  if (entries.length > 100) entries.splice(0, entries.length - 100)
  bump()
}

/** Fire one fleet action. Refuses locally when another is already in flight for the model —
 * the caller disables the button in that state; this is the belt to its suspenders. */
export async function runFleetAction(model: string, action: FleetAction, m?: FleetModel): Promise<boolean> {
  if (pendingActionFor(model, m)) {
    record({ at: Date.now(), model, action, ok: false, message: "refused locally: another action is still in flight" })
    return false
  }
  const tracks = action === "load" || action === "unload" || action === "park"
  if (tracks) {
    pending.set(model, { action, at: Date.now() })
    bump()
  }
  const wait = action === "load" || action === "choose" ? "?wait=0" : ""
  try {
    const body = await api<{ state?: string; pinned?: boolean }>(`admin/models/${encodeURIComponent(model)}/${action}${wait}`, { method: "POST" })
    record({ at: Date.now(), model, action, ok: true, message: body.state ?? (typeof body.pinned === "boolean" ? `pinned ${body.pinned}` : "accepted") })
    return true
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e)
    record({ at: Date.now(), model, action, ok: false, message })
    return false
  }
}
