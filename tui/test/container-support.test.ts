import { strict as assert } from "node:assert"
import test from "node:test"

import { classifyRadInfoVerbose } from "../src/system.ts"

// Real rad-info -v line shapes captured from production containers on gfx1200 (2026-12-19):
// the uncensored qwen4 sibling (trellis-encoded, fails startup with upstream #1389)
// and the disciplined-i4r conversion (i4/fwht128, serves).
const TRELLIS_EXCERPT = `
  format        RAD2, 28.1 GiB, little-endian
  architecture  qwen4exp
      slot 0  +0          blk.0.ffn_gate_up_exps.0.weight          trellis:codes=u4[1x1],scale=f32[1x*],trellis=i8{65536x1},trellis.mad=u32{2x1},scale.col=f32[*x128]/fwht128 1024x2048          1.07 MiB
      blk.0.ffn_gate_up_exps.0.weight              trellis:codes=u4[1x1],scale=f32[1x*],trellis=i8{65536x1},trellis.mad=u32{2x1},scale.col=f32[*x128]/fwht128 1024x2048            1.07 MiB  @22524952576  gptq block=1x*,calib=/work/iq4r/calib3,codes=u4
`

const SERVABLE_EXCERPT = `
  format        RAD2, 38.34 GiB, little-endian
  architecture  qwen4exp
      slot 0  +0          blk.0.ffn_gate_up_exps.0.weight          i4*bf16[1x128]/fwht128         1024x2048          1.03 MiB
      slot 1  +1081344    blk.0.ffn_down_exps.0.weight             i4*bf16[1x128]/fwht128         2048x512           528.00 KiB
`

test("classifyRadInfoVerbose: trellis-encoded experts are unsupported with the upstream-bug reason", () => {
  const res = classifyRadInfoVerbose(TRELLIS_EXCERPT)
  assert.equal(res.supported, false)
  assert.match(res.reason, /trellis/)
  assert.match(res.reason, /#1389/)
  assert.match(res.reason, /reconvert/i)
})

test("classifyRadInfoVerbose: i4/fwht128 experts are supported with no reason text", () => {
  const res = classifyRadInfoVerbose(SERVABLE_EXCERPT)
  assert.equal(res.supported, true)
  assert.equal(res.reason, "")
})

test("classifyRadInfoVerbose: empty or partial output is neutral-supported (never guess dead)", () => {
  assert.equal(classifyRadInfoVerbose("").supported, true)
  assert.equal(classifyRadInfoVerbose("  format        RAD2, 1 GiB\n").supported, true)
})
