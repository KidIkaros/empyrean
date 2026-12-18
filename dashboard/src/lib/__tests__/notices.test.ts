import { describe, expect, it } from "vitest"
import { crossings, LoadingClock } from "../notices"
import type { FleetModel } from "../api"

function model(id: string, state: string, extra: Partial<FleetModel> = {}): FleetModel {
  return { id, state, ...extra } as FleetModel
}

describe("crossings", () => {
  it("detects loading→resident with the measured load time", () => {
    const out = crossings({ a: "loading" }, [model("a", "resident", { load_seconds: 8.7 })])
    expect(out).toEqual([{ kind: "loaded", id: "a", loadSeconds: 8.7 }])
  })

  it("detects loading→failed with the error", () => {
    const out = crossings({ a: "loading" }, [model("a", "failed", { error: "out of memory" })])
    expect(out).toEqual([{ kind: "failed", id: "a", error: "out of memory" }])
  })

  it("ignores non-loading origins and non-terminal states", () => {
    expect(crossings({ a: "cold" }, [model("a", "resident")])).toEqual([])
    expect(crossings({ a: "loading" }, [model("a", "loading")])).toEqual([])
    expect(crossings({ a: "resident" }, [model("a", "cold")])).toEqual([])
  })

  it("ignores models absent from the previous snapshot (first poll is silent)", () => {
    expect(crossings({}, [model("a", "resident")])).toEqual([])
  })

  it("tracks several models independently", () => {
    const prev = { a: "loading", b: "loading", c: "loading" }
    const now = [model("a", "resident"), model("b", "failed"), model("c", "loading")]
    const out = crossings(prev, now)
    expect(out.map((c) => c.kind + ":" + c.id).sort()).toEqual(["failed:b", "loaded:a"])
  })
})

describe("LoadingClock", () => {
  it("measures elapsed only while loading", () => {
    const c = new LoadingClock()
    c.update([model("a", "loading")], 1000)
    expect(c.elapsed("a", 4000)).toBeCloseTo(3)
    c.update([model("a", "resident")], 5000)
    expect(c.elapsed("a", 9000)).toBeNull()
  })

  it("does not restart the clock on repeated loading polls", () => {
    const c = new LoadingClock()
    c.update([model("a", "loading")], 1000)
    c.update([model("a", "loading")], 2000)
    expect(c.elapsed("a", 3500)).toBeCloseTo(2.5)
  })

  it("unknown models read null", () => {
    expect(new LoadingClock().elapsed("never", 1000)).toBeNull()
  })
})
