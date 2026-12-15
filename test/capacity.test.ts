import { strict as assert } from "node:assert"
import test from "node:test"

import { assessKvCapacity, parseRadianceStats } from "../src/system.ts"

// Real /stats shape captured from rx9060xt fleet serving qwen3.8-27b-iq3r-s-v4 (2026-12-15).
const LIVE_STATS_JSON = {
  model: "qwen3.8-27b-iq3r-s-v4",
  version: "2.9.0",
  uptime_s: 102,
  startup_s: 45,
  in_flight: 0,
  queue_cap: 16,
  max_num_seqs: 2,
  running: 0,
  waiting: 0,
  kv_util: 0.3941259980201721,
  kv_tokens_used: 53248,
  kv_tokens_total: 135104,
  kv_tokens_cached: 53248,
  kv_tokens_max: 135104,
  prefix_hit_rate: 0.0,
  decode_tps: 0,
}

test("parseRadianceStats extracts max_num_seqs and kv capacity fields", () => {
  const stats = parseRadianceStats(LIVE_STATS_JSON)
  assert.ok(stats)
  assert.equal(stats.maxNumSeqs, 2)
  assert.equal(stats.kvTokensTotal, 135104)
  assert.equal(stats.kvTokensMax, 135104)
})

test("assessKvCapacity: healthy config (2 full sessions fit) is ok", () => {
  const cap = assessKvCapacity({ kvTokensTotal: 135104, maxNumSeqs: 2 }, 65536)
  assert.equal(cap.severity, "ok")
  assert.ok(cap.fullSessionsFit >= 2, `expected >= 2 sessions, got ${cap.fullSessionsFit}`)
  assert.ok(cap.worstCaseRatio >= 1)
})

test("assessKvCapacity: regression — the 2026-12-15 autotune-clobbered config is starved", () => {
  // In the incident, i8 KV + vision-in-VRAM starved the elastic cache so a 30229-token
  // prompt hard-failed OOM "with nothing running": capacity must have been below one
  // full session. Any capacity under 1x max_model_len must be flagged starved.
  const cap = assessKvCapacity({ kvTokensTotal: 24000, maxNumSeqs: 2 }, 65536)
  assert.equal(cap.severity, "starved")
  assert.ok(cap.message.includes("OOM"), `starved message should name the consequence: ${cap.message}`)
  assert.ok(cap.message.includes("kv-cache-dtype"), `starved message should be actionable: ${cap.message}`)
})

test("assessKvCapacity: tight zone — one full session fits but not the configured concurrency", () => {
  // 1.5x max_model_len with max_num_seqs=2: a single full-length session fits,
  // but two concurrent full sessions cannot.
  const cap = assessKvCapacity({ kvTokensTotal: 98304, maxNumSeqs: 2 }, 65536)
  assert.equal(cap.severity, "tight")
  assert.ok(cap.fullSessionsFit >= 1 && cap.fullSessionsFit < 2)
})

test("assessKvCapacity: seqs=1 has no tight zone — either fits or starved", () => {
  const okCap = assessKvCapacity({ kvTokensTotal: 65536, maxNumSeqs: 1 }, 65536)
  assert.equal(okCap.severity, "ok")
  const starvedCap = assessKvCapacity({ kvTokensTotal: 65535, maxNumSeqs: 1 }, 65536)
  assert.equal(starvedCap.severity, "starved")
})

test("assessKvCapacity: unknown when stats or ctx missing", () => {
  assert.equal(assessKvCapacity(null, 65536).severity, "unknown")
  assert.equal(assessKvCapacity({ kvTokensTotal: 0, maxNumSeqs: 2 }, 65536).severity, "unknown")
  assert.equal(assessKvCapacity({ kvTokensTotal: 135104, maxNumSeqs: 2 }, 0).severity, "unknown")
})

test("assessKvCapacity: missing max_num_seqs defaults to 1 conservatively", () => {
  const cap = assessKvCapacity({ kvTokensTotal: 70000, maxNumSeqs: 0 }, 65536)
  assert.equal(cap.severity, "ok")
})
