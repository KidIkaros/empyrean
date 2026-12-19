import { describe, expect, it } from "vitest"
import { mergeLines, visibleLines } from "../logfeed"

const line = (seq: number, level = 2, text = "x") => ({ seq, ts: 1000 + seq, level, text })

describe("mergeLines", () => {
  it("appends only what is genuinely newer", () => {
    const have = [line(1), line(2)]
    const merged = mergeLines(have, [line(2), line(3), line(4)])
    expect(merged.map((l) => l.seq)).toEqual([1, 2, 3, 4])
  })

  it("a re-poll with no new entries changes nothing", () => {
    const have = [line(1), line(2)]
    expect(mergeLines(have, [line(1), line(2)])).toBe(have)
    expect(mergeLines(have, [])).toBe(have)
  })

  it("a fresh reader takes the window as-is", () => {
    const incoming = [line(5), line(6)]
    expect(mergeLines([], incoming)).toEqual(incoming)
  })

  it("caps at the newest end, dropping the oldest", () => {
    const have = [line(1), line(2), line(3)]
    const merged = mergeLines(have, [line(4)], 3)
    expect(merged.map((l) => l.seq)).toEqual([2, 3, 4])
  })

  it("seq gaps survive as gaps — ring eviction is visible, not hidden", () => {
    const merged = mergeLines([line(1)], [line(9)])
    expect(merged.map((l) => l.seq)).toEqual([1, 9])
  })
})

describe("visibleLines", () => {
  it("filters by the level set", () => {
    const lines = [line(1, 0), line(2, 1), line(3, 2), line(4, 3)]
    expect(visibleLines(lines, new Set([0, 1])).map((l) => l.seq)).toEqual([1, 2])
    expect(visibleLines(lines, new Set([2, 3])).map((l) => l.seq)).toEqual([3, 4])
    expect(visibleLines(lines, new Set())).toEqual([])
  })
})
