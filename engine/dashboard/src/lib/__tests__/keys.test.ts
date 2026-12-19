import { describe, expect, it } from "vitest"
import {
  fmtKeyTime,
  keyNameValid,
  outcomeLine,
  outcomeOf,
  parseKeyInfo,
  parseKeyList,
  parseMinted,
  revokeBlock,
  revokeBlockLine,
  type KeyInfo,
} from "../keys"

/* Written mutation-first: every defensive boundary gets the assertion that kills its
 * mutant class — null payloads, null entries, half-valid shapes, empty strings,
 * coerced defaults — the lessons of the TUI audit applied before the fact. */

describe("parseKeyInfo", () => {
  it("parses the whole shape", () => {
    expect(parseKeyInfo({ name: "laptop", scope: "operator", created: 100, last_used: 200 })).toEqual({
      name: "laptop", scope: "operator", created: 100, last_used: 200,
    })
  })

  it("null is not a key — and neither is the json literal null", () => {
    expect(parseKeyInfo(null)).toBeNull()
    expect(parseKeyInfo(undefined)).toBeNull()
    expect(parseKeyInfo("laptop")).toBeNull()
    expect(parseKeyInfo(42)).toBeNull()
  })

  it("half-valid shapes reject whole", () => {
    expect(parseKeyInfo({ scope: "operator", created: 1 })).toBeNull()      /* no name */
    expect(parseKeyInfo({ name: "x", created: 1 })).toBeNull()              /* no scope */
    expect(parseKeyInfo({ name: "x", scope: "operator", created: 1 })!.name).toBe("x")
  })

  it("empty-string names are not keys", () => {
    expect(parseKeyInfo({ name: "", scope: "operator" })).toBeNull()
  })

  it("unknown scopes are not keys — the vocabulary is closed", () => {
    expect(parseKeyInfo({ name: "x", scope: "root" })).toBeNull()
    expect(parseKeyInfo({ name: "x", scope: "admin" })).toBeNull()
  })

  it("mistyped timestamps coerce to exactly 0 — never NaN, never undefined", () => {
    const info = parseKeyInfo({ name: "x", scope: "service", created: "yesterday", last_used: null })
    expect(info).not.toBeNull()
    expect(info!.created).toBe(0)
    expect(info!.last_used).toBe(0)
  })
})

describe("parseKeyList", () => {
  it("parses the engine's envelope", () => {
    const list = parseKeyList({ object: "list", data: [
      { name: "a", scope: "operator", created: 1, last_used: 2 },
      { name: "b", scope: "service", created: 3, last_used: 0 },
    ] })
    expect(list).toHaveLength(2)
    expect(list![1].name).toBe("b")
  })

  it("the json literal null is a clean rejection, never a throw", () => {
    expect(parseKeyList(null)).toBeNull()
  })

  it("a null ENTRY inside the array rejects the whole answer", () => {
    expect(parseKeyList({ object: "list", data: [null] })).toBeNull()
  })

  it("one malformed entry poisons the whole list — half-truth is no truth", () => {
    expect(parseKeyList({ object: "list", data: [
      { name: "a", scope: "operator", created: 1, last_used: 2 },
      { scope: "service" },
    ] })).toBeNull()
  })

  it("a missing data array is not a list", () => {
    expect(parseKeyList({ object: "list" })).toBeNull()
    expect(parseKeyList({ object: "list", data: {} })).toBeNull()
  })

  it("an empty ring is an empty list, not an error", () => {
    expect(parseKeyList({ object: "list", data: [] })).toEqual([])
  })
})

describe("parseMinted", () => {
  it("carries the plaintext exactly once", () => {
    const minted = parseMinted({ name: "x", scope: "operator", created: 1, key: "rad-abc" })
    expect(minted).not.toBeNull()
    expect(minted!.plaintext).toBe("rad-abc")
    expect(minted!.info.name).toBe("x")
  })

  it("an empty-string key is not a mint — the shown-once box never presents nothing", () => {
    expect(parseMinted({ name: "x", scope: "operator", key: "" })).toBeNull()
  })

  it("missing key material is not a mint", () => {
    expect(parseMinted({ name: "x", scope: "operator" })).toBeNull()
    expect(parseMinted(null)).toBeNull()
    expect(parseMinted({ name: "x", scope: "operator", key: 42 })).toBeNull()
  })
})

describe("outcomeOf / outcomeLine — the taxonomy", () => {
  it("maps every status to its class", () => {
    expect(outcomeOf(null).kind).toBe("unavailable")
    expect(outcomeOf(401).kind).toBe("unauthorized")
    expect(outcomeOf(403).kind).toBe("forbidden")
    expect(outcomeOf(404, { list: true }).kind).toBe("pre-keyring")
    expect(outcomeOf(404).kind).toBe("refused")  /* mutations: 404 is the absent key, a refusal */
    expect(outcomeOf(400).kind).toBe("refused")
    expect(outcomeOf(409).kind).toBe("refused")
    expect(outcomeOf(200).kind).toBe("ok")
    expect(outcomeOf(500).kind).toBe("error")
  })

  it("the lines say what can be done next, per class", () => {
    expect(outcomeLine(outcomeOf(null), "")).toMatch(/is it serving/)
    expect(outcomeLine(outcomeOf(404, { list: true }), "")).toMatch(/predates the keyring/)
    expect(outcomeLine(outcomeOf(403), "")).toMatch(/operator-scope/)
    /* the refused class passes the engine's remedy through whole */
    expect(outcomeLine(outcomeOf(409), "create its replacement first")).toBe("create its replacement first")
  })
})

describe("revokeBlock — the client-side invariant shadow", () => {
  const ring: KeyInfo[] = [
    { name: "op", scope: "operator", created: 1, last_used: 0 },
    { name: "svc", scope: "service", created: 2, last_used: 0 },
  ]

  it("the ring's last key blocks as last-key", () => {
    expect(revokeBlock([ring[0]], "op")).toBe("last-key")
    expect(revokeBlockLine("last-key")).toMatch(/never empties/)
  })

  it("the last operator blocks while service keys remain", () => {
    expect(revokeBlock(ring, "op")).toBe("last-operator")
    expect(revokeBlockLine("last-operator")).toMatch(/operator replacement/)
  })

  it("service keys never block", () => {
    expect(revokeBlock(ring, "svc")).toBeNull()
  })

  it("a second operator frees the first", () => {
    const wider = [...ring, { name: "op2", scope: "operator" as const, created: 3, last_used: 0 }]
    expect(revokeBlock(wider, "op")).toBeNull()
  })

  it("unknown names never block — the server's 404 is the answer", () => {
    expect(revokeBlock(ring, "ghost")).toBeNull()
  })
})

describe("keyNameValid", () => {
  it("accepts the engine's alphabet", () => {
    expect(keyNameValid("laptop")).toBe(true)
    expect(keyNameValid("ci-runner.2_x")).toBe(true)
  })

  it("refuses what the engine refuses", () => {
    expect(keyNameValid("")).toBe(false)
    expect(keyNameValid("has space")).toBe(false)
    expect(keyNameValid("slash/inside")).toBe(false)
    expect(keyNameValid("x".repeat(65))).toBe(false)
  })
})

describe("fmtKeyTime", () => {
  it("zero is never, literally", () => {
    expect(fmtKeyTime(0)).toBe("never")
  })

  it("otherwise an iso-ish minute stamp", () => {
    expect(fmtKeyTime(1734480000)).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/)
  })
})
