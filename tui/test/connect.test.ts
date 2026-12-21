import { strict as assert } from "node:assert"
import test from "node:test"
import {
  normalizeEndpointUrl,
  stripStaleContextCache,
  wireLocalAuxCompression,
} from "../src/connect.ts"

test("normalizeEndpointUrl normalizes bare host:port, root URL, and /v1 URL", () => {
  assert.deepEqual(normalizeEndpointUrl("192.168.1.200:8098"), {
    rootUrl: "http://192.168.1.200:8098",
    apiBaseUrl: "http://192.168.1.200:8098/v1",
    hostPort: "192.168.1.200:8098",
  })
  assert.deepEqual(normalizeEndpointUrl("http://domain.local:8098/v1/"), {
    rootUrl: "http://domain.local:8098",
    apiBaseUrl: "http://domain.local:8098/v1",
    hostPort: "domain.local:8098",
  })
})

test("stripStaleContextCache removes matching endpoint entries and preserves others", () => {
  const input = [
    "context_lengths:",
    "  google/gemini-3-flash@https://openrouter.ai/v1:",
    "    1048576",
    "  qwen4-35b-a3b-disciplined-i4r@http://127.0.0.1:8098/v1: 65536",
    "  qwen3.8-27b-iq3r-s-v4@http://127.0.0.1:8098/v1:",
    "    65536",
    "  other@http://192.168.1.50:1234/v1: 32768",
    "",
  ].join("\n")
  const { updated, removed } = stripStaleContextCache(input, "http://127.0.0.1:8098/v1")
  assert.equal(removed, 2)
  assert.ok(updated.includes("google/gemini-3-flash"))
  assert.ok(updated.includes("other@http://192.168.1.50:1234/v1"))
  assert.ok(!updated.includes("127.0.0.1:8098"))
})

test("wireLocalAuxCompression updates auxiliary.compression while preserving comments", () => {
  const input = [
    "# top comment",
    "model:",
    "  default: active",
    "auxiliary:",
    "  vision:",
    "    provider: auto",
    "  compression:",
    "    provider: auto",
    "    model: google/gemini-3-flash-preview",
    "    base_url: ''",
    "    timeout: 120",
    "",
  ].join("\n")
  const out = wireLocalAuxCompression(input, "http://domain.local:8098", "fast")
  assert.ok(out.includes("# top comment"))
  assert.ok(out.includes("    provider: empyrean"))
  assert.ok(out.includes("    model: fast"))
  assert.ok(out.includes("    base_url: http://domain.local:8098/v1"))
  assert.ok(out.includes("    timeout: 120"))
  assert.ok(out.includes("  vision:\n    provider: auto"))
})
