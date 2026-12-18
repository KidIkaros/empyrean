import { describe, expect, it } from "vitest"
import { loadingText } from "../progress"

describe("loadingText", () => {
  it("reads as a percentage while the container bytes flow", () => {
    expect(loadingText(undefined, { phase: "reading", read_bytes: 0, total_bytes: 1000 })).toBe("reading 0%")
    expect(loadingText(undefined, { phase: "reading", read_bytes: 430, total_bytes: 1000 })).toBe("reading 43%")
    expect(loadingText(undefined, { phase: "reading", read_bytes: 1000, total_bytes: 1000 })).toBe("reading 100%")
  })

  it("clamps the percentage rather than printing nonsense past the total", () => {
    expect(loadingText(undefined, { phase: "reading", read_bytes: 1200, total_bytes: 1000 })).toBe("reading 100%")
  })

  it("falls back to the bare phase before the read total is known", () => {
    expect(loadingText(undefined, { phase: "preparing" })).toBe("preparing")
    expect(loadingText(undefined, { phase: "starting" })).toBe("starting")
    expect(loadingText(undefined, { phase: "reading" })).toBe("reading")
    expect(loadingText(undefined, { phase: "reading", read_bytes: 5 })).toBe("reading")
  })

  it("falls back to the doing text, then the bare word, without a phase", () => {
    expect(loadingText("compiling kernels", undefined)).toBe("compiling kernels")
    expect(loadingText(undefined, undefined)).toBe("loading")
    expect(loadingText(undefined, {})).toBe("loading")
  })
})
