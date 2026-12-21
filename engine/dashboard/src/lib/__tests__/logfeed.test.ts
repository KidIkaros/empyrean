import { describe, expect, it } from "vitest"
import {
  classifyLine,
  extractDiagnostics,
  extractModelTag,
  filterLines,
  formatLogExport,
  lineRowAccent,
  mergeLines,
  visibleLines,
} from "../logfeed"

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

describe("extractModelTag", () => {
  it("extracts bracketed model tags with or without rank suffix", () => {
    expect(extractModelTag("I[qwen4-35b-a3b-disciplined-i4r] vram claim 11.01 GiB")).toBe("qwen4-35b-a3b-disciplined-i4r")
    expect(extractModelTag("W[qwen3.8-27b-iq3r-s-v4/r0] startup report: ok")).toBe("qwen3.8-27b-iq3r-s-v4")
  })

  it("extracts fleet lifecycle model names", () => {
    expect(extractModelTag("I model qwen4-35b-a3b-disciplined-i4r: unloading: idle for its ttl")).toBe("qwen4-35b-a3b-disciplined-i4r")
    expect(extractModelTag("I prefix cache: saved 10459 entries")).toBeNull()
  })
})

describe("classifyLine", () => {
  it("tags alerts, lifecycle, memory, and performance lines", () => {
    expect(classifyLine(line(1, 1, "W[m] startup report: link-below-max"))).toEqual(
      expect.arrayContaining(["alerts", "performance"]),
    )
    expect(classifyLine(line(2, 2, "I model foo: unloading: idle for its ttl"))).toContain("lifecycle")
    expect(classifyLine(line(3, 2, "I prefix cache: saved 10459 entries (41836 tokens)"))).toContain("memory")
    expect(classifyLine(line(4, 2, "I[m] kv cache 876.95 MiB a card"))).toContain("memory")
    expect(classifyLine(line(5, 2, "I[m] vram claim 11.01 GiB"))).toContain("performance")
  })
})

describe("filterLines", () => {
  const sample = [
    line(1, 0, "E[alpha] failed to open socket"),
    line(2, 1, "W[beta] startup report: link-below-max"),
    line(3, 2, "I model alpha: loaded on card(s) 0 in 12.5 s, holding 9.10 GiB a card"),
    line(4, 2, "I prefix cache: saved 100 entries (400 tokens), 12.3 MiB in 0.1 s (/tmp/a)"),
  ]
  const allLevels = new Set([0, 1, 2])

  it("filters by substring case-insensitively", () => {
    const res = filterLines(sample, { levels: allLevels, category: "all", model: "all", query: "SOCKET" })
    expect(res.regexError).toBeNull()
    expect(res.lines.map((l) => l.seq)).toEqual([1])
  })

  it("supports /regex/flags and handles invalid regex safely", () => {
    const ok = filterLines(sample, { levels: allLevels, category: "all", model: "all", query: "/loaded.*12\\.5/i" })
    expect(ok.regexError).toBeNull()
    expect(ok.lines.map((l) => l.seq)).toEqual([3])

    const bad = filterLines(sample, { levels: allLevels, category: "all", model: "all", query: "/[unclosed/" })
    expect(bad.lines).toEqual([])
    expect(bad.regexError).toBeTruthy()
  })

  it("filters by category and model tag", () => {
    const byModel = filterLines(sample, { levels: allLevels, category: "all", model: "alpha", query: "" })
    expect(byModel.lines.map((l) => l.seq)).toEqual([1, 3])

    const byCat = filterLines(sample, { levels: allLevels, category: "memory", model: "all", query: "" })
    expect(byCat.lines.map((l) => l.seq)).toEqual([4])
  })
})

describe("extractDiagnostics", () => {
  it("counts errors, warnings, idle TTL unloads, ring gaps, load summary, cache, and perf notes", () => {
    const sample = [
      line(1, 0, "E[m] boom"),
      line(2, 1, "W[m] startup report: link-below-max"),
      line(5, 2, "I[m] note swap-in-use: 3.23 GiB of swap is in use"),
      line(6, 2, "I[m] note iommu-translated: DMA-FQ"),
      line(7, 2, "I model qwen4-35b-a3b-disciplined-i4r: loaded on card(s) 0 in 92.8 s, holding 11.01 GiB a card (paging owner 2)"),
      line(8, 2, "I prefix cache: saved 10459 entries (41836 tokens), 745.92 MiB in 0.6 s (/home/mo/cache)"),
      line(9, 2, "I model qwen4-35b-a3b-disciplined-i4r: unloading: idle for its ttl"),
      line(10, 1, "W server: memory sidecar at http://127.0.0.1:18100 unreachable or refusing"),
    ]
    const d = extractDiagnostics(sample)
    expect(d.errors).toBe(1)
    expect(d.warnings).toBe(2)
    expect(d.idleUnloads).toBe(1)
    expect(d.ringGaps).toBe(1)
    expect(d.lastLoad).toEqual({ model: "qwen4-35b-a3b-disciplined-i4r", seconds: "92.8", vram: "11.01 GiB" })
    expect(d.prefixCache).toBe("saved 10459 entries")
    expect(d.perfNotes).toEqual(
      expect.arrayContaining([
        "PCIe link below max",
        "Swap in use",
        "IOMMU translated (DMA-FQ)",
        "Memory sidecar warning",
      ]),
    )
  })
})

describe("formatLogExport and lineRowAccent", () => {
  it("formats lines with timestamps and trailing newline", () => {
    const out = formatLogExport([line(1, 2, "I hello"), line(2, 1, "W care")], (ts) => `t${ts}`)
    expect(out).toBe("t1001  I hello\nt1002  W care\n")
    expect(formatLogExport([], () => "t")).toBe("")
  })

  it("highlights errors, warnings, and idle TTL unloads", () => {
    expect(lineRowAccent(line(1, 0, "E err"))).toBe("bg-destructive/10")
    expect(lineRowAccent(line(2, 2, "I model x: unloading: idle for its ttl"))).toBe("bg-amber-500/15")
    expect(lineRowAccent(line(3, 1, "W warn"))).toBe("bg-amber-500/10")
    expect(lineRowAccent(line(4, 2, "I normal"))).toBeUndefined()
  })
})
