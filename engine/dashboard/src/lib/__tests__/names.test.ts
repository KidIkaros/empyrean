import { describe, it, expect } from "vitest"
import { displayNameOf, fullNameOf, hasOwnName } from "../names"

/* The naming law: display name primary, canonical id beside it. The display name is the
 * operator-authored metadata.display_name the fleet serves — never invented, never derived
 * from the id. These tests pin the law itself, not a typography preference. */

describe("displayNameOf", () => {
  it("prefers the operator-authored display name", () => {
    expect(displayNameOf({ id: "qwen4-35b-a3b-disciplined-i4r", metadata: { display_name: "Qwen 4 35B Disciplined" } }))
      .toBe("Qwen 4 35B Disciplined")
  })

  it("falls back to the canonical id when no display name exists", () => {
    expect(displayNameOf({ id: "qwen4-35b-a3b-disciplined-i4r" })).toBe("qwen4-35b-a3b-disciplined-i4r")
    expect(displayNameOf({ id: "qwen4-35b-a3b-disciplined-i4r", metadata: {} })).toBe("qwen4-35b-a3b-disciplined-i4r")
  })

  it("never accepts non-string or empty metadata as a name", () => {
    expect(displayNameOf({ id: "m", metadata: { display_name: "" } })).toBe("m")
    expect(displayNameOf({ id: "m", metadata: { display_name: 42 } })).toBe("m")
    expect(displayNameOf({ id: "m", metadata: { display_name: null } })).toBe("m")
  })
})

describe("fullNameOf", () => {
  it("arranges display name primary with the canonical id beside it", () => {
    expect(fullNameOf({ id: "qwen4-35b-a3b-disciplined-i4r", metadata: { display_name: "Qwen 4 35B Disciplined" } }))
      .toBe("Qwen 4 35B Disciplined · qwen4-35b-a3b-disciplined-i4r")
  })

  it("never duplicates the id when there is no display name", () => {
    expect(fullNameOf({ id: "plain-model" })).toBe("plain-model")
  })
})

describe("hasOwnName", () => {
  it("is true only when a real display name exists", () => {
    expect(hasOwnName({ id: "m", metadata: { display_name: "Name" } })).toBe(true)
    expect(hasOwnName({ id: "m" })).toBe(false)
    expect(hasOwnName({ id: "m", metadata: { display_name: "" } })).toBe(false)
  })
})
