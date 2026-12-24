/* wizard unit coverage — the pure seams: harness config merging (commented-yaml surgery!),
 * resume state machine, model scanning/classification. Everything filesystem-bound runs
 * against tmpdir fixtures; nothing here may touch a real server or real config. */

import assert from "node:assert/strict"
import { mkdtempSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { mergeAiderConfig, mergeHermesConfig, mergeOpencodeConfig } from "../src/init/harnesses.ts"
import { probeGpu, scanForModels, sizeHintFromName } from "../src/init/probe.ts"
import { isValidEndpoint, meshState, parseVallumLine, renderConnectUnit, renderServeUnit } from "../src/init/mesh.ts"
import { CHAPTER_ORDER, loadState, markComplete, remainingChapters, saveState } from "../src/init/state.ts"

const EP = { baseUrl: "http://127.0.0.1:8098/v1", model: "qwen3.8-27b-iq3r-s-v4" }

test("hermes merge on absent config produces a valid keyless shape", () => {
  const out = mergeHermesConfig(null, EP)
  assert.match(out, /^  provider: custom:empyrean$/m)
  assert.match(out, /^  base_url: http:\/\/127\.0\.0\.1:8098\/v1$/m)
  assert.match(out, /^providers:$/m)
  assert.match(out, /^  empyrean:$/m)
  assert.match(out, /^    base_url: http:\/\/127\.0\.0\.1:8098\/v1$/m)
  assert.match(out, /^    api_key: empyrean-keyless$/m)
})

test("hermes merge preserves comments and unrelated keys — surgery, never round-trip", () => {
  const existing = [
    "# the operator's hand-written comment must survive",
    "model:",
    '  default: "old-model"',
    '  provider: "custom"',
    '  base_url: "http://192.168.1.5:1234/v1"',
    "  context_length: 65536",
    "",
    "# a comment inside the file body",
    "providers:",
    "  otherentry:",
    "    api: http://example.com/v1",
    "",
  ].join("\n")
  const out = mergeHermesConfig(existing, EP)
  assert.ok(out.includes("# the operator's hand-written comment must survive"), "comment preserved")
  assert.ok(out.includes("# a comment inside the file body"), "body comment preserved")
  assert.ok(out.includes("context_length: 65536"), "unrelated key preserved")
  assert.ok(out.includes("otherentry:"), "existing provider entries preserved")
  assert.ok(out.includes("empyrean:"), "empyrean entry added")
  assert.match(out, /^  provider: custom:empyrean$/m, "provider repointed")
  assert.match(out, /^  base_url: http:\/\/127\.0\.0\.1:8098\/v1$/m, "base url repointed")
})

test("hermes merge is idempotent — a second run adds no duplicate entry", () => {
  const once = mergeHermesConfig(null, EP)
  const twice = mergeHermesConfig(once, EP)
  assert.equal((twice.match(/^  empyrean:$/gm) ?? []).length, 1)
})

test("opencode merge produces the openai-compatible provider shape", () => {
  const out = mergeOpencodeConfig(null, EP)
  const doc = JSON.parse(out)
  assert.equal(doc.provider.empyrean.npm, "@ai-sdk/openai-compatible")
  assert.equal(doc.provider.empyrean.options.baseURL, EP.baseUrl)
  assert.ok(doc.provider.empyrean.models[EP.model])
  assert.equal(doc.model, `empyrean/${EP.model}`)
})

test("opencode merge preserves unrelated existing providers", () => {
  const existing = JSON.stringify({ provider: { anthropic: { npm: "@ai-sdk/anthropic" } }, model: "anthropic/claude" })
  const doc = JSON.parse(mergeOpencodeConfig(existing, EP))
  assert.ok(doc.provider.anthropic, "existing provider survives")
  assert.ok(doc.provider.empyrean, "empyrean added")
  assert.equal(doc.model, "anthropic/claude", "an existing default model is never overridden")
})

test("aider merge writes the openai-compatible trio", () => {
  const out = mergeAiderConfig(null, EP)
  assert.match(out, /^openai-api-base: http:\/\/127\.0\.0\.1:8098$/m)
  assert.match(out, /^openai-api-key:/m)
  assert.match(out, /^model: openai\/qwen3\.8-27b-iq3r-s-v4$/m)
})

test("sizeHint reads parameter counts out of filenames", () => {
  assert.equal(sizeHintFromName("qwen3.8-27b-iq3r.rad"), 27)
  assert.equal(sizeHintFromName("LFM-3-1.7B-uncensored.gguf"), 1.7)
  assert.equal(sizeHintFromName("no-size-here.rad"), null)
})

test("scanForModels classifies forms and ignores tiny artifacts", () => {
  const dir = mkdtempSync(join(tmpdir(), "wizard-scan-"))
  mkdirSync(join(dir, "library"), { recursive: true })
  writeFileSync(join(dir, "library", "big-27b.rad"), Buffer.alloc(1024 * 1024, 1))
  writeFileSync(join(dir, "library", "weights-7b.gguf"), Buffer.alloc(200 * 1024 * 1024, 1))
  writeFileSync(join(dir, "library", "shard-of-checkpoint.safetensors"), Buffer.alloc(200 * 1024 * 1024, 1))
  writeFileSync(join(dir, "library", "tiny.gguf"), Buffer.alloc(1024, 1))
  const found = scanForModels([dir], undefined, 3)
  const forms = Object.fromEntries(found.map((m) => [m.path.split("/").pop(), m.form]))
  assert.equal(forms["big-27b.rad"], "rad")
  assert.equal(forms["weights-7b.gguf"], "gguf")
  assert.equal(forms["shard-of-checkpoint.safetensors"], undefined, "shards report as their directory, not per-file")
  assert.ok(found.some((m) => m.form === "safetensors" && m.path === join(dir, "library")), "checkpoint dir recorded once")
  assert.equal(forms["tiny.gguf"], undefined, "sub-100MB files are never models")
})

test("resume state machine — completion narrows what remains", () => {
  const dir = mkdtempSync(join(tmpdir(), "wizard-state-"))
  const path = join(dir, "state.json")
  let state = loadState(path)
  assert.deepEqual(remainingChapters(state), CHAPTER_ORDER)
  state = markComplete(state, "preflight")
  state = markComplete(state, "engine")
  saveState(state, path)
  const reloaded = loadState(path)
  assert.deepEqual(remainingChapters(reloaded), CHAPTER_ORDER.filter((c) => c !== "preflight" && c !== "engine"))
  assert.equal(reloaded.completed.preflight !== undefined, true)
})

test("state file is written 0600 — it records what the machine runs", () => {
  const dir = mkdtempSync(join(tmpdir(), "wizard-perms-"))
  const path = join(dir, "state.json")
  saveState({ version: 1, completed: {}, facts: {} }, path)
  const mode = statSync(path).mode & 0o777
  assert.equal(mode, 0o600)
})

test("scanForModels follows huggingface snapshot symlinks — the blob-layout truth", () => {
  const dir = mkdtempSync(join(tmpdir(), "wizard-hf-"))
  const blobDir = join(dir, "models--org--thing", "blobs")
  const snapDir = join(dir, "models--org--thing", "snapshots", "abc123")
  mkdirSync(blobDir, { recursive: true })
  mkdirSync(snapDir, { recursive: true })
  writeFileSync(join(blobDir, "deadbeef"), Buffer.alloc(200 * 1024 * 1024, 1))
  symlinkSync(join(blobDir, "deadbeef"), join(snapDir, "thing-7b.gguf"))
  const found = scanForModels([dir], undefined, 4)
  assert.ok(found.some((m) => m.form === "gguf" && m.path.endsWith("thing-7b.gguf")), "symlinked snapshot names surface as models")
})

test("parseVallumLine accepts the production line shape and diagnoses bad pastes precisely", () => {
  const hexA = "a".repeat(2400)
  const hexB = "b".repeat(2400)
  const good = `vallum1:0007:${hexA}:${hexB}`
  const parsed = parseVallumLine(good)
  assert.ok(parsed?.valid, "a full suite-0x0007 line parses")
  assert.equal(parsed?.suite, "0007")

  const truncated = parseVallumLine(`vallum1:0007:${hexA.slice(0, 100)}`)
  assert.equal(truncated?.valid, false)
  assert.match(truncated?.problem ?? "", /parts|truncated/, "truncation is named, not just rejected")

  const shortHex = parseVallumLine("vallum1:0007:abcd:ef01")
  assert.equal(shortHex?.valid, false)
  assert.match(shortHex?.problem ?? "", /truncated|hex chars/, "short hex explains kilobyte reality")

  const garbage = parseVallumLine("vallum1:0007:" + "x".repeat(100) + ":" + hexB)
  assert.equal(garbage?.valid, false)
  assert.match(garbage?.problem ?? "", /non-hex/, "non-hex is named")

  const notVallum = parseVallumLine("ssh-ed25519 AAAA...")
  assert.equal(notVallum?.valid, false)
  assert.match(notVallum?.problem ?? "", /vallum1/, "wrong key type says copy the whole line")
})

test("meshState reads identity and peers from a mesh home without trusting them", () => {
  const dir = mkdtempSync(join(tmpdir(), "wizard-mesh-"))
  mkdirSync(join(dir, "units"), { recursive: true })
  assert.deepEqual(
    ((s) => ({ hasIdentity: s.hasIdentity, peerCount: s.peerCount, serveUnitExists: s.serveUnitExists }))(meshState(dir, join(dir, "units"))),
    { hasIdentity: false, peerCount: 0, serveUnitExists: false },
    "empty mesh home is empty, not an error",
  )
  writeFileSync(join(dir, "vallum-identity.json"), JSON.stringify({ public_line: "vallum1:0007:aa:bb" }))
  writeFileSync(join(dir, "vallum-peers.txt"), "vallum1:0007:cc:dd\n\nvallum1:0007:ee:ff\n")
  writeFileSync(join(dir, "units", "empyrean-mesh.service"), "x")
  const st = meshState(dir, join(dir, "units"))
  assert.equal(st.hasIdentity, true)
  assert.equal(st.peerCount, 2, "blank lines in the peers file do not count as peers")
  assert.equal(st.serveUnitExists, true)
  assert.equal(st.publicLine, "vallum1:0007:aa:bb")
})

test("mesh unit rendering matches the production shape byte-for-byte in the load-bearing parts", () => {
  const serve = renderServeUnit("/usr/bin/empyrean-mesh", "0.0.0.0:9443", "127.0.0.1:8099")
  assert.match(serve, /ExecStart=\/usr\/bin\/empyrean-mesh tunnel serve --listen 0\.0\.0\.0:9443 --target 127\.0\.0\.1:8099 --mesh-attest/)
  assert.match(serve, /WantedBy=default\.target/)
  const connect = renderConnectUnit("/usr/bin/empyrean-mesh", "192.168.1.5:9443", "vallum1:0007:AA:BB", "127.0.0.1:8098")
  assert.match(connect, /tunnel connect 192\.168\.1\.5:9443 --peer-pin "vallum1:0007:AA:BB" --listen 127\.0\.0\.1:8098/)
})

test("isValidEndpoint accepts seed endpoints and rejects shapeless input", () => {
  assert.ok(isValidEndpoint("192.168.1.200:9443"))
  assert.ok(isValidEndpoint("skygyard.lan:9443"))
  assert.ok(!isValidEndpoint("192.168.1.200"))
  assert.ok(!isValidEndpoint("192.168.1.200:99999"))
  assert.ok(!isValidEndpoint(":9443"))
})

test("probeGpu skips bridge functions and reports the real GPU — the regression that halved facts", () => {
  /* one AMD card is several PCI functions — bridges, audio, the gpu itself — and only
   * the true gpu carries mem_info_vram_total. the first probe returned on the first
   * AMD function it saw, which was usually a bridge: vram read null and tuning math
   * died downstream. the fixture sorts the bridge FIRST because readdir order is what
   * made the original bug intermittent. */
  const dir = mkdtempSync(join(tmpdir(), "wizard-sysfs-"))
  const bridge = join(dir, "0000:03:00.0")
  const gpu = join(dir, "0000:03:00.1")
  const foreign = join(dir, "0000:00:01.0")
  for (const d of [bridge, gpu, foreign]) mkdirSync(d, { recursive: true })
  writeFileSync(join(bridge, "vendor"), "0x1002\n") // AMD bridge — no mem_info, must not win
  writeFileSync(join(gpu, "vendor"), "0x1002\n")
  writeFileSync(join(gpu, "mem_info_vram_total"), String(16 * 1024 ** 3) + "\n")
  writeFileSync(join(foreign, "vendor"), "0x8086\n") // intel — never a candidate
  writeFileSync(join(foreign, "mem_info_vram_total"), String(1024 ** 3) + "\n")

  const fact = probeGpu(dir)
  assert.equal(fact.present, true)
  assert.equal(fact.vendor, "amd")
  assert.equal(fact.vramGiB, 16, "vram math: bytes to GiB, one decimal")
})

test("probeGpu with no amd function carrying vram reports absent, not half-empty", () => {
  const dir = mkdtempSync(join(tmpdir(), "wizard-sysfs-empty-"))
  const bridge = join(dir, "0000:03:00.0")
  mkdirSync(bridge, { recursive: true })
  writeFileSync(join(bridge, "vendor"), "0x1002\n")
  const fact = probeGpu(dir)
  assert.equal(fact.present, false)
})
