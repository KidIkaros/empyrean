import { strict as assert } from "node:assert"
import test from "node:test"

import { parseRadInfoOutput } from "../src/system.ts"

// Real rad-info output captured from ling-3.0-tiny-iq8r.rad on the rx9060xt machine.
const REAL_RAD_INFO = `
/mnt/usb/radiance-rad/ling-3.0-tiny-iq8r.rad
  format        RAD2, 7.95 GiB, little-endian
  architecture  bailinghybrid
  model         bailinghybrid
  source quant  (none)
  recipe        20 line(s) -- --recipe prints it
  created by    rad-convert Nov 15 2026 from hfsrc/Ling-3.0-tiny

  section          offset        bytes    count
  strings            248     1.87 MiB        -
  metadata       1957544     2.11 KiB       90
  directory      1959704   829.95 KiB     6249
  planes         2809568   193.22 KiB    12366
  encodings      3007424     2.22 KiB        4
  vocab          3009696     2.54 MiB        -
  profile        5677416          0 B        0
  data           6291456     7.94 GiB     6249

metadata (90)
  n_layers                               24
`

test("parseRadInfoOutput extracts format, arch, and tensor count from real output", () => {
  const parsed = parseRadInfoOutput(REAL_RAD_INFO)
  assert.equal(parsed.formatOk, true)
  assert.equal(parsed.arch, "bailinghybrid")
  assert.equal(parsed.tensorCount, 6249)
  assert.equal(parsed.modelName, "bailinghybrid")
})

test("parseRadInfoOutput rejects garbage", () => {
  const parsed = parseRadInfoOutput("this is not rad-info output\nat all")
  assert.equal(parsed.formatOk, false)
  assert.equal(parsed.arch, "")
  assert.equal(parsed.tensorCount, 0)
})

test("parseRadInfoOutput flags empty tensor plane even when format line exists", () => {
  const empty = `
/x.rad
  format        RAD2, 0 B, little-endian
  architecture  foo
  data           6291456         0 B        0
`
  const parsed = parseRadInfoOutput(empty)
  assert.equal(parsed.formatOk, true)
  assert.equal(parsed.tensorCount, 0)
})
