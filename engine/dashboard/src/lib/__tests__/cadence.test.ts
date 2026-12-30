import { describe, expect, it } from "vitest"
import type { Fleet, Stats } from "../api"
import { BUSY_POLL_MS, IDLE_POLL_MS, isBusyLive, pollCadenceFor } from "../cadence"

const fleet = (models: Fleet["models"]): Fleet =>
  ({
    version: "t",
    uptime_s: 1,
    models,
    cards: [],
    groups: [],
    host: {},
    warm_up: {},
  }) as Fleet

describe("polling cadence", () => {
  it("polls fast when a model is loading, waiting, or in flight", () => {
    expect(pollCadenceFor(fleet([{ id: "a", state: "cold" }]))).toBe(IDLE_POLL_MS)
    expect(pollCadenceFor(fleet([{ id: "a", state: "loading" }]))).toBe(BUSY_POLL_MS)
    expect(pollCadenceFor(fleet([{ id: "a", state: "resident", in_flight: 1 }]))).toBe(BUSY_POLL_MS)
    expect(pollCadenceFor(fleet([{ id: "a", state: "cold", waiting: 2 }]))).toBe(BUSY_POLL_MS)
  })

  it("polls fast for a busy model and slow for an idle one", () => {
    const idle = { model: "m", uptime_s: 1, in_flight: 0, jobs: { running: 0 } } as Stats
    const busy = { model: "m", uptime_s: 1, in_flight: 2, running: 1, jobs: { running: 0 } } as Stats
    expect(isBusyLive(idle)).toBe(false)
    expect(pollCadenceFor(idle)).toBe(IDLE_POLL_MS)
    expect(pollCadenceFor(busy)).toBe(BUSY_POLL_MS)
    expect(pollCadenceFor(null)).toBe(BUSY_POLL_MS)
  })
})
