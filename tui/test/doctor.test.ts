import { strict as assert } from "node:assert"
import test from "node:test"

import { analyzeFleetConfigHealth, analyzeHostPerf, assessKvDrift, parseFleetYamlModels } from "../src/system.ts"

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

test("assessKvDrift: block-rounding noise is within calibration", () => {
  const d = assessKvDrift(135104, 131072)
  assert.equal(d.severity, "ok")
  assert.match(d.message, /\+3%/)
})

test("assessKvDrift: severe underestimate of provisioning means overestimating capacity — dangerous drift", () => {
  // autotune predicts 131072 but the server only provisioned 60% of that:
  // the estimator overestimates what fits, plans will starve
  const d = assessKvDrift(78643, 131072)
  assert.equal(d.severity, "drift")
  assert.match(d.message, /overestimates/)
})

test("assessKvDrift: large overprovisioning means the estimator wastes capacity", () => {
  const d = assessKvDrift(200000, 131072)
  assert.equal(d.severity, "drift")
  assert.match(d.message, /underestimates/)
})

test("assessKvDrift: missing inputs are unknown, never a crash", () => {
  assert.equal(assessKvDrift(0, 131072).severity, "unknown")
  assert.equal(assessKvDrift(135104, 0).severity, "unknown")
})

test("parseFleetYamlModels picks up autotune prediction metadata", async () => {
  const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs")
  const { tmpdir } = await import("node:os")
  const { join } = await import("node:path")
  const dir = mkdtempSync(join(tmpdir(), "radtui-fleet-"))
  const fp = join(dir, "fleet.yaml")
  writeFileSync(fp, `server:\n  host: 127.0.0.1\nmodels:\n  some-model:\n    model: /x.rad\n    max-model-len: 65536\n    max-num-seqs: 2\n    metadata:\n      autotuned: true\n      autotune-kv-tokens: 131072\n      autotune-kv-mib: 2212\n`)
  const entries = parseFleetYamlModels(fp)
  rmSync(dir, { recursive: true, force: true })
  assert.equal(entries.length, 1)
  assert.equal(entries[0]!.autotuneKvTokens, 131072)
})

test("analyzeHostPerf flags Intel amd_iommu=off, high swap, and stale context cache", () => {
  const checks = analyzeHostPerf({
    cpuVendor: "GenuineIntel",
    cmdline: "BOOT_IMAGE=/vmlinuz amd_iommu=off quiet",
    swapUsedBytes: 3.5 * 1024 ** 3,
    staleCtxEntries: ["qwen4-35b-a3b-disciplined-i4r cached=65536 < live=131072"],
  })
  assert.equal(checks.length, 3)
  assert.equal(checks.find((c) => c.id === "host-iommu-flag")?.status, "warn")
  assert.match(checks.find((c) => c.id === "host-iommu-flag")?.fixHint ?? "", /iommu=pt/)
  assert.equal(checks.find((c) => c.id === "host-swap-pressure")?.status, "warn")
  assert.equal(checks.find((c) => c.id === "hermes-ctx-cache")?.status, "warn")
})

test("analyzeHostPerf stays silent on clean AMD host", () => {
  const checks = analyzeHostPerf({
    cpuVendor: "AuthenticAMD",
    cmdline: "amd_iommu=off quiet",
    swapUsedBytes: 128 * 1024 ** 2,
    staleCtxEntries: [],
  })
  assert.equal(checks.length, 0)
})
