import type { FleetModel } from "@/lib/api"

/** Which buttons a model's state allows: pinned blocks unload, an in-flight action blocks
 * everything. Kept free of DOM imports so tests can pin the interaction rules. */
export function modelActionState(model: FleetModel, pending: string | null) {
  const busy = pending !== null || !!model.doing
  const inflight = model.in_flight ?? 0
  const state = model.state
  const pinned = !!model.pinned
  return {
    busy,
    inflight,
    canLoad: !busy && (state === "cold" || state === "failed" || state === "parked"),
    canPark: !busy && state === "resident",
    pinned,
    canUnload: !busy && (state === "resident" || state === "parked") && !pinned,
    canPin: !busy && !pinned && (state === "resident" || state === "cold" || state === "parked"),
    loadLabel: state === "parked" ? "Restore" : "Load",
  }
}
