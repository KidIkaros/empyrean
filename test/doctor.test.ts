import { strict as assert } from "node:assert"
import test from "node:test"

import { analyzeFleetConfigHealth } from "../src/system.ts"

// Modeled on the real autotune-clobbered fleet.yaml: hardcoded /mnt paths,
// prefix-cache-save with no prefix-cache-mib anywhere (the server warns it
// "saves nothing"), entries whose drive may not be mounted.
const AUTOTUNE_CLOBBERED_YAML = `
models:
  qwen38:
    model: /mnt/usb-ATA_SPCC_Solid_State_0123456789ABCDE-0:0-part2/radiance-rad/qwen3.8-27b-iq3r-s-v4.rad
    max-model-len: 65536
    kv-cache-dtype: i8
    prefix-cache-save: /tmp/prefix
  ling3tiny:
    model: /mnt/usb-ATA_SPCC_Solid_State_0123456789ABCDE-0:0-part2/radiance-rad/ling-3.0-tiny-iq8r.rad
    max-model-len: 32768
    prefix-cache-save: /tmp/prefix2
`

// Modeled on the hand-restored known-good config.
const HEALTHY_YAML = `
models:
  qwen38:
    model: \${RADIANCE_RAD_DIR}/qwen3.8-27b-iq3r-s-v4.rad
    max-model-len: 65536
    kv-cache-dtype: i4r
    vision-tower-placement: ram
    priority: 10
    prefix-cache-save: /tmp/prefix
    prefix-cache-mib: 512
`

test("analyzeFleetConfigHealth flags missing model files", () => {
  const entries = [
    { id: "qwen38", radPath: "/mnt/usb/qwen.rad" },
    { id: "ling3tiny", radPath: "/mnt/usb/ling.rad" },
  ]
  const health = analyzeFleetConfigHealth(HEALTHY_YAML, entries, (p) => p.includes("qwen"))
  assert.deepEqual(health.missingIds, ["ling3tiny"])
})

test("analyzeFleetConfigHealth detects dead prefix-cache-save without mib", () => {
  const entries = [{ id: "qwen38", radPath: "/x/qwen.rad" }]
  const health = analyzeFleetConfigHealth(AUTOTUNE_CLOBBERED_YAML, entries, () => true)
  assert.equal(health.deadPrefixEntries, 2)
})

test("analyzeFleetConfigHealth counts hardcoded /mnt paths", () => {
  const entries = [{ id: "qwen38", radPath: "/x/qwen.rad" }]
  const health = analyzeFleetConfigHealth(AUTOTUNE_CLOBBERED_YAML, entries, () => true)
  assert.equal(health.hardcodedMounts, 2)
})

test("analyzeFleetConfigHealth passes a clean hand-tuned config", () => {
  const entries = [{ id: "qwen38", radPath: "/x/qwen.rad" }]
  const health = analyzeFleetConfigHealth(HEALTHY_YAML, entries, () => true)
  assert.equal(health.missingIds.length, 0)
  assert.equal(health.deadPrefixEntries, 0)
  assert.equal(health.hardcodedMounts, 0)
  assert.equal(health.entryCount, 1)
})

test("analyzeFleetConfigHealth: save+mib paired is not dead config", () => {
  const yaml = "    prefix-cache-save: /a\n    prefix-cache-mib: 256\n    prefix-cache-save: /b\n    prefix-cache-mib: 256\n"
  const health = analyzeFleetConfigHealth(yaml, [], () => true)
  assert.equal(health.deadPrefixEntries, 0)
})
