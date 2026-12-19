import { strict as assert } from "node:assert"
import test from "node:test"

import { mergeEndpointRows, type PresetItem } from "../src/system.ts"

/* fixture shapes captured from the live fleet /v1/models on rx9060xt (2026-12-19):
 * 40 entries = 16 canonical + 24 aliases. Aliases carry `parent` at their canonical id;
 * canonical entries carry serving state even without admin access. */
const API_MODELS = [
  { id: "qwen3.8-27b-iq3r-s-v4", maxModelLen: 65536, parent: "", state: "resident" },
  { id: "qwen38", maxModelLen: 0, parent: "qwen3.8-27b-iq3r-s-v4", state: "" },
  { id: "default", maxModelLen: 0, parent: "qwen3.8-27b-iq3r-s-v4", state: "" },
  { id: "coding", maxModelLen: 0, parent: "qwen3.8-27b-iq3r-s-v4", state: "" },
  { id: "qwen4-35b-a3b-disciplined-i4r", maxModelLen: 65536, parent: "", state: "cold" },
  { id: "qwen4-disciplined", maxModelLen: 0, parent: "qwen4-35b-a3b-disciplined-i4r", state: "" },
]

function localPreset(id: string, modelId: string, fleetAliases: string[] = []): PresetItem {
  return {
    id,
    friendlyName: id,
    label: id,
    badge: "",
    tagline: "",
    vramNote: "",
    sourceType: "rad",
    radPath: `/models/${id}.rad`,
    modelId,
    sizeGiB: 10,
    ctx: 65536,
    kv: "i8",
    placement: "full",
    summary: "",
    fleetAliases,
  }
}

test("mergeEndpointRows: canonical endpoint models absent from the catalog become endpoint rows", () => {
  const merged = mergeEndpointRows([], API_MODELS)
  assert.equal(merged.length, 2)
  const ids = merged.map((p) => p.id).sort()
  assert.deepEqual(ids, ["qwen3.8-27b-iq3r-s-v4", "qwen4-35b-a3b-disciplined-i4r"])
  for (const row of merged) {
    assert.equal(row.endpointOnly, true)
    assert.equal(row.radPath, "")
    assert.equal(row.badge, "endpoint")
  }
})

test("mergeEndpointRows: aliases never become rows but are folded into fleetAliases + summary", () => {
  const merged = mergeEndpointRows([], API_MODELS)
  const disciplined = merged.find((p) => p.id === "qwen4-35b-a3b-disciplined-i4r")
  assert.ok(disciplined)
  assert.deepEqual(disciplined.fleetAliases, ["qwen4-disciplined"])
  assert.match(disciplined.summary, /qwen4-disciplined/)
  assert.ok(!merged.some((p) => p.id === "default" || p.id === "coding"))
})

test("mergeEndpointRows: models the local catalog already covers are not duplicated", () => {
  const local = [localPreset("qwen38-local", "qwen3.8-27b-iq3r-s-v4")]
  const merged = mergeEndpointRows(local, API_MODELS)
  assert.equal(merged.filter((p) => p.modelId === "qwen3.8-27b-iq3r-s-v4").length, 1)
  assert.equal(merged.length, 2) // local row + the disciplined endpoint addition
  assert.equal(merged[0].endpointOnly, undefined)
})

test("mergeEndpointRows: catalog membership by alias also suppresses duplication", () => {
  const local = [localPreset("qwen38", "qwen38", ["qwen3.8-27b-iq3r-s-v4"])]
  const merged = mergeEndpointRows(local, API_MODELS)
  assert.ok(!merged.some((p) => p.endpointOnly && p.id === "qwen3.8-27b-iq3r-s-v4"))
})

test("mergeEndpointRows: empty endpoint data is a pass-through, not a wipe", () => {
  const local = [localPreset("x", "x")]
  assert.equal(mergeEndpointRows(local, []).length, 1)
  assert.equal(mergeEndpointRows([], []).length, 0)
})
