import { describe, expect, it } from "vitest"
import type { ChatThread } from "../chat"
import { buildDataset, buildFineTuneRow, cleanMessages, datasetJsonl, estimateDatasetTokens, usableThreads } from "../dataset"

const thread = (over: Partial<ChatThread>): ChatThread => ({
  id: "t1", title: "Test", modelId: "lfm3", updatedAt: 1, messages: [],
  ...over,
})

describe("dataset builder", () => {
  it("drops failed and empty turns, keeps clean roles", () => {
    const t = thread({
      messages: [
        { id: "1", role: "user", content: "  Hello  ", createdAt: 1 },
        { id: "2", role: "assistant", content: "Broken", error: "OOM", createdAt: 2 },
        { id: "3", role: "assistant", content: "  Hi there  ", reasoning: "secret", createdAt: 3 },
        { id: "4", role: "user", content: "   ", createdAt: 4 },
      ],
    })
    expect(cleanMessages(t)).toEqual([
      { role: "user", content: "Hello" },
      { role: "assistant", content: "Hi there" },
    ])
  })

  it("requires a user turn and an assistant answer", () => {
    expect(buildFineTuneRow(thread({ messages: [{ id: "1", role: "user", content: "Hi", createdAt: 1 }] }))).toBeNull()
    const good = thread({ messages: [
      { id: "1", role: "user", content: "Hi", createdAt: 1 },
      { id: "2", role: "assistant", content: "Hello", createdAt: 2 },
    ] })
    expect(buildFineTuneRow(good)).toEqual({ messages: [{ role: "user", content: "Hi" }, { role: "assistant", content: "Hello" }] })
  })

  it("builds selected rows and OpenAI-style JSONL", () => {
    const a = thread({ id: "a", messages: [
      { id: "1", role: "user", content: "Question", createdAt: 1 },
      { id: "2", role: "assistant", content: "Answer", createdAt: 2 },
    ] })
    const b = thread({ id: "b", messages: [
      { id: "1", role: "user", content: "Only question", createdAt: 1 },
    ] })
    expect(usableThreads([a, b]).map((t) => t.id)).toEqual(["a"])
    expect(buildDataset([a, b], new Set(["b"]))).toEqual([])
    const rows = buildDataset([a, b], new Set(["a"]))
    expect(estimateDatasetTokens(rows)).toBe(4)
    expect(datasetJsonl(rows)).toBe('{"messages":[{"role":"user","content":"Question"},{"role":"assistant","content":"Answer"}]}\n')
    expect(datasetJsonl([])).toBe("")
  })
})
