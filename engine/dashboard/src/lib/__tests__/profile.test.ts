import { describe, expect, it } from "vitest"
import { buildProfile, drafterLabel, loadProfiles, saveProfile, type ModelGraph } from "../profile"

const graph: ModelGraph = {
  model: { arch: "nanbeige", quant: "", n_layers: 22, n_embd: 3072, n_vocab: 166144, max_seqs: 2 },
  counts: { ops: 4, weights: 3, weight_bytes: 1000, arena_bytes: 200, host_arena_bytes: 0, scratch_bytes: 50 },
  drafter: { name: "dflash2", kind: "block", depth: 7, block: 8 },
  notes: ["first note", "second note", "third note", "fourth note", "fifth note"],
  ops: [
    {
      op: "gemm", index: 0, count: 10, geometry: "m=1",
      bands: [{ span: "all", device: { kernel: "gemm_iq8r", plugin: "libr4d", family: "gemm" } }],
      weights: [{ bytes: 700, tier: "vram" }],
    },
    {
      op: "norm", index: 1, count: 4, geometry: "n=3072",
      bands: [{ span: "all", device: { kernel: "rmsnorm", plugin: "libgeneric", family: "norm" } }],
      weights: [{ bytes: 100, tier: "pinned" }],
    },
    {
      op: "draft", index: 2, count: 2, geometry: "t=1",
      bands: [{ span: "all", host: { kernel: "dflash", plugin: "libr4d", family: "dflash" } }],
      weights: [{ bytes: 200, tier: "disk" }],
    },
    {
      op: "elem", index: 3, geometry: "n=8",
      bands: [{ span: "all", device: { kernel: "add", plugin: "libavx", family: "elem" } }],
    },
  ],
}

describe("model profile capture", () => {
  it("turns the engine graph into a compact profile", () => {
    const p = buildProfile(graph, { server: { max_model_len: 131072, max_num_seqs: 2 } }, { kvBytes: 4000, now: 123 })
    expect(p).not.toBeNull()
    expect(p).toMatchObject({
      capturedAt: 123, arch: "nanbeige", quant: "", layers: 22, width: 3072, vocab: 166144,
      maxContext: 131072, maxSeqs: 2, ops: 4, weights: 3, weightBytes: 1000, arenaBytes: 200,
      hostArenaBytes: 0, scratchBytes: 50, kvBytes: 4000,
      drafter: { name: "dflash2", kind: "block", depth: 7, block: 8 },
      weightTiers: { onCard: 700, host: 100, drive: 200 },
    })
    expect(p!.families).toEqual([
      { name: "gemm", launches: 10 }, { name: "norm", launches: 4 },
      { name: "dflash", launches: 2 }, { name: "elem", launches: 1 },
    ])
    expect(p!.libraries).toEqual([
      { name: "libr4d", launches: 12 }, { name: "libgeneric", launches: 4 }, { name: "libavx", launches: 1 },
    ])
    expect(p!.notes).toEqual(["first note", "second note", "third note", "fourth note"])
    expect(drafterLabel(p)).toBe("dflash2 · depth 7 · block 8")
    expect(drafterLabel(null)).toBe("none")
  })

  it("rejects an error body or an empty graph", () => {
    expect(buildProfile(null)).toBeNull()
    expect(buildProfile({ error: { message: "cold" } } as unknown as ModelGraph)).toBeNull()
    expect(buildProfile({ ops: [] })).toBeNull()
  })

  it("keeps notes short and kvBytes absent when unknown", () => {
    const p = buildProfile({ ...graph, notes: ["x".repeat(300)], drafter: undefined }, null, { now: 1 })
    expect(p!.notes[0].length).toBe(220)
    expect(p!.kvBytes).toBeNull()
    expect(p!.maxContext).toBeNull()
    expect(p!.drafter).toBeNull()
  })
})

describe("profile storage", () => {
  it("loads safely when storage is missing or holds garbage", () => {
    expect(loadProfiles()).toEqual({})
  })

  it("saves, updates, and skips identical profiles", () => {
    const store = new Map<string, string>()
    const fake = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => { store.set(k, v) },
    }
    const prev = (globalThis as { localStorage?: unknown }).localStorage
    ;(globalThis as { localStorage?: unknown }).localStorage = fake
    try {
      const p = buildProfile(graph, { server: { max_model_len: 131072 } }, { now: 5 })!
      expect(saveProfile("m1", p)).toBe(true)
      expect(saveProfile("m1", { ...p, capturedAt: 99 })).toBe(false)
      const loaded = loadProfiles()
      expect(Object.keys(loaded)).toEqual(["m1"])
      expect(loaded.m1.kvBytes).toBeNull()
      expect(saveProfile("m1", { ...p, kvBytes: 777, capturedAt: 10 })).toBe(true)
      expect(loadProfiles().m1.kvBytes).toBe(777)
    } finally {
      ;(globalThis as { localStorage?: unknown }).localStorage = prev
    }
  })
})
