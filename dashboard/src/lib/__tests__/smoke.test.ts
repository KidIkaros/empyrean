import { describe, expect, it } from "vitest"
import { fBytes } from "../format"

describe("harness smoke", () => {
  it("runs", () => {
    expect(fBytes(1024)).toBe("1.00 KiB")
  })
})
