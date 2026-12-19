import { strict as assert } from "node:assert"
import test from "node:test"

import { diffFleetTransitions, type FleetSnapshot } from "../src/system.ts"

/* The notification contract: the operator must SEE fleet model lifecycle events
 * the moment telemetry knows them — the 2026-12-19 incident was silent eviction
 * chaos; the fix made eviction impossible, but visibility is its own feature.
 * Facts only: transitions report what state changed, never inferred causes. */

function snap(models: Array<[string, string]>, uptimeS = 100): FleetSnapshot {
  return {
    version: "2.10.1",
    uptimeS,
    models: models.map(([id, state]) => ({
      id,
      state,
      inFlight: 0,
      waiting: 0,
      aliases: [],
      placement: "",
      pinned: false,
    })),
  }
}

test("a model reaching resident surfaces as ready", () => {
  const prev = snap([["disciplined", "loading"]])
  const next = snap([["disciplined", "resident"]])
  const transitions = diffFleetTransitions(prev, next)
  assert.equal(transitions.length, 1)
  assert.equal(transitions[0].kind, "ready")
  assert.equal(transitions[0].modelId, "disciplined")
})

test("a resident going cold surfaces as unloaded — the eviction signal", () => {
  const prev = snap([["disciplined", "resident"], ["qwen38", "cold"]])
  const next = snap([["disciplined", "cold"], ["qwen38", "loading"]])
  const transitions = diffFleetTransitions(prev, next)
  assert.equal(transitions.length, 1)
  assert.equal(transitions[0].kind, "unloaded")
  assert.equal(transitions[0].modelId, "disciplined")
})

test("a model entering failed surfaces as failed", () => {
  const prev = snap([["disciplined", "loading"]])
  const next = snap([["disciplined", "failed"]])
  const transitions = diffFleetTransitions(prev, next)
  assert.equal(transitions.length, 1)
  assert.equal(transitions[0].kind, "failed")
})

test("no previous snapshot means no transition storm at startup", () => {
  const next = snap([["disciplined", "resident"], ["qwen38", "failed"]])
  assert.deepEqual(diffFleetTransitions(null, next), [])
})

test("unchanged states produce no transitions", () => {
  const prev = snap([["disciplined", "resident"]])
  const next = snap([["disciplined", "resident"]])
  assert.deepEqual(diffFleetTransitions(prev, next), [])
})

test("a server restart suppresses the everything-went-cold noise", () => {
  const prev = snap([["disciplined", "resident"], ["qwen38", "resident"]], 9000)
  const next = snap([["disciplined", "cold"], ["qwen38", "cold"]], 12)
  assert.deepEqual(diffFleetTransitions(prev, next), [])
})

test("loading transitions stay silent — only outcomes are events", () => {
  const prev = snap([["disciplined", "cold"]])
  const next = snap([["disciplined", "loading"]])
  assert.deepEqual(diffFleetTransitions(prev, next), [])
})

test("a model vanishing from the fleet list is not an unload", () => {
  const prev = snap([["disciplined", "resident"]])
  const next = snap([], 101)
  assert.deepEqual(diffFleetTransitions(prev, next), [])
})

test("several transitions in one tick all surface", () => {
  const prev = snap([["disciplined", "resident"], ["qwen38", "loading"]])
  const next = snap([["disciplined", "cold"], ["qwen38", "resident"]])
  const kinds = diffFleetTransitions(prev, next).map((t) => `${t.modelId}:${t.kind}`)
  assert.deepEqual(kinds.sort(), ["disciplined:unloaded", "qwen38:ready"])
})

test("format renders the factual state arrows, several joined per tick", async () => {
  const { formatFleetTransitions } = await import("../src/system.ts")
  const prev = snap([["disciplined", "resident"], ["qwen38", "loading"]])
  const next = snap([["disciplined", "cold"], ["qwen38", "resident"]])
  const text = formatFleetTransitions(diffFleetTransitions(prev, next))
  assert.ok(text.includes("disciplined"))
  assert.ok(text.includes("resident→cold") || text.includes("resident -> cold"))
  assert.ok(text.includes("qwen38"))
  assert.ok(/failed/i.test(formatFleetTransitions([
    { modelId: "m", kind: "failed", from: "loading", to: "failed" },
  ])), "failure must be loudly visible")
})
