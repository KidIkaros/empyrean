import { describe, it, expect } from "vitest"
import { DASH, fin, fBytes, bytesParts, fRate, fNum, fSig, fPct, fDur, fClock, fAgo } from "../format"

describe("fin", () => {
  it("returns true for finite numbers", () => {
    expect(fin(0)).toBe(true)
    expect(fin(1)).toBe(true)
    expect(fin(-1)).toBe(true)
    expect(fin(1e308)).toBe(true)
    expect(fin(Number.MIN_VALUE)).toBe(true)
  })

  it("returns false for non-finite numbers", () => {
    expect(fin(NaN)).toBe(false)
    expect(fin(Infinity)).toBe(false)
    expect(fin(-Infinity)).toBe(false)
  })

  it("returns false for non-number types", () => {
    expect(fin(null)).toBe(false)
    expect(fin(undefined)).toBe(false)
    expect(fin("42")).toBe(false)
    expect(fin({})).toBe(false)
    expect(fin([])).toBe(false)
    expect(fin(true)).toBe(false)
  })
})

describe("DASH", () => {
  it("is the en-dash character", () => {
    expect(DASH).toBe("–")
    expect(DASH.length).toBe(1)
  })
})

describe("fBytes", () => {
  // Non-finite inputs
  it("returns DASH for null", () => {
    expect(fBytes(null)).toBe(DASH)
  })
  it("returns DASH for undefined", () => {
    expect(fBytes(undefined)).toBe(DASH)
  })
  it("returns DASH for NaN", () => {
    expect(fBytes(NaN)).toBe(DASH)
  })
  it("returns DASH for Infinity", () => {
    expect(fBytes(Infinity)).toBe(DASH)
  })
  it("returns DASH for -Infinity", () => {
    expect(fBytes(-Infinity)).toBe(DASH)
  })

  // Zero and small values (B unit)
  it("formats 0 as '0 B'", () => {
    expect(fBytes(0)).toBe("0 B")
  })
  it("formats 1 as '1 B'", () => {
    expect(fBytes(1)).toBe("1 B")
  })
  it("formats 99 as '99 B'", () => {
    expect(fBytes(99)).toBe("99 B")
  })
  it("formats 100 as '100 B'", () => {
    expect(fBytes(100)).toBe("100 B")
  })
  it("formats 1023 as '1023 B'", () => {
    expect(fBytes(1023)).toBe("1023 B")
  })

  // KiB boundary
  it("formats 1024 as '1.00 KiB'", () => {
    expect(fBytes(1024)).toBe("1.00 KiB")
  })
  it("formats 1536 (1.5 KiB) as '1.50 KiB'", () => {
    expect(fBytes(1536)).toBe("1.50 KiB")
  })
  it("formats 10240 (10 KiB) as '10.0 KiB'", () => {
    expect(fBytes(10240)).toBe("10.0 KiB")
  })
  it("formats 102400 (100 KiB) as '100 KiB'", () => {
    expect(fBytes(102400)).toBe("100 KiB")
  })
  it("formats 1048575 (1023.999 KiB) with the rounding carry as '1024 KiB'", () => {
    /* one byte under a MiB: the display rounds up within the unit rather than rolling over —
     * the boundary artifact is pinned, not celebrated */
    expect(fBytes(1048575)).toBe("1024 KiB")
  })

  // MiB boundary
  it("formats 1048576 (1 MiB) as '1.00 MiB'", () => {
    expect(fBytes(1048576)).toBe("1.00 MiB")
  })
  it("formats 1073741824 (1 GiB) as '1.00 GiB'", () => {
    expect(fBytes(1073741824)).toBe("1.00 GiB")
  })
  it("formats 107374182400 (100 GiB) as '100 GiB'", () => {
    expect(fBytes(107374182400)).toBe("100 GiB")
  })

  // GiB boundary
  it("formats 1099511627776 (1 TiB) as '1.00 TiB'", () => {
    expect(fBytes(1099511627776)).toBe("1.00 TiB")
  })

  // Beyond TiB (clamped at TiB unit)
  it("formats 1024 TiB as '1024 TiB'", () => {
    expect(fBytes(1099511627776 * 1024)).toBe("1024 TiB")
  })
  it("formats 1 TiB + 1 GiB as '1.00 TiB'", () => {
    /* qwen's draft read this as 1025 TiB — that is the GiB figure; in TiB it is 1.0009 */
    const val = 1099511627776 + 1073741824
    expect(fBytes(val)).toBe("1.00 TiB")
  })

  // Negative values
  it("preserves negative sign for -1", () => {
    expect(fBytes(-1)).toBe("-1 B")
  })
  it("preserves negative sign for -1024", () => {
    expect(fBytes(-1024)).toBe("-1.00 KiB")
  })
  it("preserves negative sign for -1048576", () => {
    expect(fBytes(-1048576)).toBe("-1.00 MiB")
  })

  // Precision transitions within B
  it("uses 0 decimal places for v >= 100 (i=0)", () => {
    expect(fBytes(100)).toBe("100 B")
    expect(fBytes(999)).toBe("999 B")
  })
  it("uses 1 decimal place for 10 <= v < 100 (i>0)", () => {
    expect(fBytes(10240)).toBe("10.0 KiB")
    expect(fBytes(1024 * 99)).toBe("99.0 KiB")
  })
  it("uses 2 decimal places for v < 10 (i>0)", () => {
    expect(fBytes(1024)).toBe("1.00 KiB")
    expect(fBytes(1024 * 9)).toBe("9.00 KiB")
  })
})

describe("bytesParts", () => {
  it("returns [DASH, ''] for null", () => {
    expect(bytesParts(null)).toEqual([DASH, ""])
  })
  it("returns [DASH, ''] for undefined", () => {
    expect(bytesParts(undefined)).toEqual([DASH, ""])
  })
  it("returns [DASH, ''] for NaN", () => {
    expect(bytesParts(NaN)).toEqual([DASH, ""])
  })
  it("splits '0 B' into ['0', 'B']", () => {
    expect(bytesParts(0)).toEqual(["0", "B"])
  })
  it("splits '1.00 KiB' into ['1.00', 'KiB']", () => {
    expect(bytesParts(1024)).toEqual(["1.00", "KiB"])
  })
  it("splits '100 MiB' into ['100', 'MiB']", () => {
    expect(bytesParts(100 * 1024 * 1024)).toEqual(["100", "MiB"])
  })
  it("splits negative '-1.50 GiB' into ['-1.50', 'GiB']", () => {
    expect(bytesParts(-1.5 * 1024 * 1024 * 1024)).toEqual(["-1.50", "GiB"])
  })
})

describe("fRate", () => {
  it("returns DASH for null", () => {
    expect(fRate(null)).toBe(DASH)
  })
  it("returns DASH for undefined", () => {
    expect(fRate(undefined)).toBe(DASH)
  })
  it("returns DASH for NaN", () => {
    expect(fRate(NaN)).toBe(DASH)
  })
  it("appends /s to fBytes result", () => {
    expect(fRate(0)).toBe("0 B/s")
    expect(fRate(1024)).toBe("1.00 KiB/s")
    expect(fRate(1048576)).toBe("1.00 MiB/s")
  })
})

describe("fNum", () => {
  it("returns DASH for null", () => {
    expect(fNum(null)).toBe(DASH)
  })
  it("returns DASH for undefined", () => {
    expect(fNum(undefined)).toBe(DASH)
  })
  it("returns DASH for NaN", () => {
    expect(fNum(NaN)).toBe(DASH)
  })
  it("returns DASH for Infinity", () => {
    expect(fNum(Infinity)).toBe(DASH)
  })

  it("formats 0 with 0 digits as '0'", () => {
    expect(fNum(0)).toBe("0")
  })
  it("formats 1234 with 0 digits as '1,234'", () => {
    expect(fNum(1234)).toBe("1,234")
  })
  it("formats 1234567 with 0 digits as '1,234,567'", () => {
    expect(fNum(1234567)).toBe("1,234,567")
  })
  it("formats -5 with 0 digits as '-5'", () => {
    expect(fNum(-5)).toBe("-5")
  })
  it("formats 0 with 2 digits as '0.00'", () => {
    expect(fNum(0, 2)).toBe("0.00")
  })
  it("formats 1.5 with 1 digit as '1.5'", () => {
    expect(fNum(1.5, 1)).toBe("1.5")
  })
  it("formats 1.25 with 2 digits as '1.25'", () => {
    expect(fNum(1.25, 2)).toBe("1.25")
  })
  it("formats 999999 with 0 digits as '999,999'", () => {
    expect(fNum(999999)).toBe("999,999")
  })
  it("formats 1000000 with 0 digits as '1,000,000'", () => {
    expect(fNum(1000000)).toBe("1,000,000")
  })
})

describe("fSig", () => {
  it("returns DASH for non-finite inputs", () => {
    expect(fSig(null)).toBe(DASH)
    expect(fSig(undefined)).toBe(DASH)
    expect(fSig(NaN)).toBe(DASH)
    expect(fSig(Infinity)).toBe(DASH)
  })

  it("uses zero decimals at |v| >= 100, with thousands separators", () => {
    expect(fSig(100)).toBe("100")
    expect(fSig(1234)).toBe("1,234")
    expect(fSig(99999)).toBe("99,999")
  })

  it("uses one decimal for 10 <= |v| < 100", () => {
    expect(fSig(10)).toBe("10.0")
    expect(fSig(22)).toBe("22.0")
    expect(fSig(99.94)).toBe("99.9")
  })

  it("uses two decimals below 10", () => {
    expect(fSig(2)).toBe("2.00")
    expect(fSig(0.33)).toBe("0.33")
    expect(fSig(9.999)).toBe("10.00")  /* band chosen on the raw value, digits stay at two */
  })

  it("negatives follow the same bands", () => {
    expect(fSig(-1234)).toBe("-1,234")
    expect(fSig(-22)).toBe("-22.0")
    expect(fSig(-0.5)).toBe("-0.50")
  })
})

describe("fPct", () => {
  it("returns DASH for non-finite inputs", () => {
    expect(fPct(null)).toBe(DASH)
    expect(fPct(undefined)).toBe(DASH)
    expect(fPct(NaN)).toBe(DASH)
    expect(fPct(Infinity)).toBe(DASH)
  })

  it("scales by 100 with one digit by default", () => {
    expect(fPct(0)).toBe("0.0")
    expect(fPct(0.5)).toBe("50.0")
    expect(fPct(1)).toBe("100.0")
    expect(fPct(-0.5)).toBe("-50.0")
  })

  it("honors the digits argument", () => {
    expect(fPct(0.1234, 2)).toBe("12.34")
    expect(fPct(0.1234, 0)).toBe("12")
  })
})

describe("fDur", () => {
  it("returns DASH for non-finite inputs", () => {
    expect(fDur(null)).toBe(DASH)
    expect(fDur(undefined)).toBe(DASH)
    expect(fDur(NaN)).toBe(DASH)
  })

  it("milliseconds below a second", () => {
    expect(fDur(0)).toBe("0 ms")
    expect(fDur(0.5)).toBe("500 ms")
    expect(fDur(0.999)).toBe("999 ms")
  })

  it("seconds below a minute, one digit under ten", () => {
    expect(fDur(1)).toBe("1.0 s")
    expect(fDur(5.5)).toBe("5.5 s")
    expect(fDur(9.9)).toBe("9.9 s")
    expect(fDur(10)).toBe("10 s")
    expect(fDur(59)).toBe("59 s")
  })

  it("minutes and hours with zero-padded remainders", () => {
    expect(fDur(60)).toBe("1 m 00 s")
    expect(fDur(125)).toBe("2 m 05 s")
    expect(fDur(3599)).toBe("59 m 59 s")
    expect(fDur(3600)).toBe("1 h 00 m")
    expect(fDur(3661)).toBe("1 h 01 m")
    expect(fDur(86399)).toBe("23 h 59 m")
  })

  it("days beyond a day", () => {
    expect(fDur(86400)).toBe("1 d 0 h")
    expect(fDur(90000)).toBe("1 d 1 h")
    expect(fDur(172800)).toBe("2 d 0 h")
  })
})

describe("fClock", () => {
  /* Local-time dependent by design (it renders wall time for the operator's own zone), so the
   * assertions pin shape and padding, not absolute hours. */
  it("renders zero-padded hh:mm by default", () => {
    expect(fClock(0)).toMatch(/^\d{2}:\d{2}$/)
    expect(fClock(3661)).toMatch(/^\d{2}:\d{2}$/)
  })

  it("appends seconds when asked", () => {
    expect(fClock(3661, true)).toMatch(/^\d{2}:\d{2}:\d{2}$/)
    expect(fClock(0, true).split(":")).toHaveLength(3)
  })

  it("agrees with Date arithmetic in whatever zone the test runs", () => {
    const t = 1700000000
    const d = new Date(t * 1000)
    const p = (n: number) => String(n).padStart(2, "0")
    expect(fClock(t)).toBe(p(d.getHours()) + ":" + p(d.getMinutes()))
    expect(fClock(t, true)).toBe(p(d.getHours()) + ":" + p(d.getMinutes()) + ":" + p(d.getSeconds()))
  })
})

describe("fAgo", () => {
  it("is the duration since, suffixed", () => {
    expect(fAgo(0, 0)).toBe("0 ms ago")
    expect(fAgo(0, 5000)).toBe("5.0 s ago")
    expect(fAgo(0, 60000)).toBe("1 m 00 s ago")
    expect(fAgo(0, 3600000)).toBe("1 h 00 m ago")
  })

  it("never reads negative when the clock ran backwards", () => {
    expect(fAgo(5000, 0)).toBe("0 ms ago")
  })
})
