import { describe, expect, it } from "vitest"
import type { FleetModel } from "@/lib/api"
import { modelActionState } from "@/lib/model-actions"

const base: FleetModel = { id: "qwen", state: "resident" }

describe("modelActionState", () => {
  it("offers park and unload on a resident model and offers load on cold or parked", () => {
    expect(modelActionState(base, null)).toMatchObject({ canLoad: false, canPark: true, canUnload: true, canPin: true, loadLabel: "Load" })
    expect(modelActionState({ ...base, state: "cold" }, null)).toMatchObject({ canLoad: true, canPark: false, canUnload: false, canPin: true })
    expect(modelActionState({ ...base, state: "parked" }, null)).toMatchObject({ canLoad: true, canUnload: true, loadLabel: "Restore" })
  })

  it("blocks unload and pin changes while pinned, and disables every action while busy", () => {
    expect(modelActionState({ ...base, pinned: true }, null)).toMatchObject({ pinned: true, canUnload: false, canPin: false })
    expect(modelActionState({ ...base, doing: "park" }, null)).toMatchObject({ busy: true, canLoad: false, canPark: false, canUnload: false, canPin: false })
    expect(modelActionState(base, "load")).toMatchObject({ busy: true, inflight: 0 })
  })
})
