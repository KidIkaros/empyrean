import { describe, expect, it } from "vitest"
import { MESH_FRESH_WINDOW_S, activeSessionLabel, formatAgo, meshFreshness } from "../mesh"

describe("meshFreshness", () => {
  const now = 1_800_000_000

  it("a handshake inside the window is fresh", () => {
    const r = meshFreshness(now - 3, now)
    expect(r.fresh).toBe(true)
    expect(r.agoSeconds).toBe(3)
  })

  it("the window boundary is the TUI's — the pulse parity contract", () => {
    expect(MESH_FRESH_WINDOW_S).toBe(8)
    expect(meshFreshness(now - MESH_FRESH_WINDOW_S + 1, now).fresh).toBe(true)
    expect(meshFreshness(now - MESH_FRESH_WINDOW_S - 1, now).fresh).toBe(false)
  })

  it("a missing timestamp is neither fresh nor aged", () => {
    expect(meshFreshness(undefined, now)).toEqual({ fresh: false, agoSeconds: null })
  })

  it("clock skew never goes negative — a peer's book slightly ahead of us", () => {
    expect(meshFreshness(now + 30, now).agoSeconds).toBe(0)
  })
})

describe("formatAgo", () => {
  it("reads seconds under a minute and a half, minutes past it", () => {
    expect(formatAgo(0)).toBe("0s")
    expect(formatAgo(89)).toBe("89s")
    expect(formatAgo(90)).toBe("2m")
    expect(formatAgo(300)).toBe("5m")
  })
})

describe("activeSessionLabel", () => {
  it("pluralizes honestly", () => {
    expect(activeSessionLabel(0)).toBe("sessions")
    expect(activeSessionLabel(undefined)).toBe("sessions")
    expect(activeSessionLabel(1)).toBe("1 active session")
    expect(activeSessionLabel(3)).toBe("3 active sessions")
  })
})
