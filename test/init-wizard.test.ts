/* wizard unit coverage — the pure seams: harness config merging (commented-yaml surgery!),
 * resume state machine, model scanning/classification. Everything filesystem-bound runs
 * against tmpdir fixtures; nothing here may touch a real server or real config. */

import assert from "node:assert/strict"
import { mkdtempSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { mergeAiderConfig, mergeHermesConfig, mergeOpencodeConfig } from "../src/init/harnesses.ts"
import { scanForModels, sizeHintFromName } from "../src/init/probe.ts"
import { CHAPTER_ORDER, loadState, markComplete, remainingChapters, saveState } from "../src/init/state.ts"

const EP = { baseUrl: "http://127.0.0.1:8098/v1", model: "qwen3.8-27b-iq3r-s-v4" }

test("hermes merge on absent config produces a valid keyless shape", () => {
  const out = mergeHermesConfig(null, EP)
  assert.match(out, /provider: "empyrean"/)
  assert.match(out, /base_url: "http:\/\/127\.0\.0\.1:8098\/v1"/)
  assert.match(out, /^providers:$/m)
  assert.match(out, /^  empyrean:$/m)
  assert.match(out, /api: http:\/\/127\.0\.0\.1:8098\/v1/)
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
  assert.match(out, /^  provider: "empyrean"$/m, "provider repointed")
  assert.match(out, /^  base_url: "http:\/\/127\.0\.0\.1:8098\/v1"$/m, "base url repointed")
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
