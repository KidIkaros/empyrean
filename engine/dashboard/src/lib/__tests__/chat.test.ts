import { describe, expect, it } from "vitest"
import { buildChatBody, computeMetrics, deriveTitle, parseSseDataLine, splitThinkTags, DEFAULT_CHAT_PARAMS } from "../chat"

describe("splitThinkTags", () => {
  it("extracts completed think tags and keeps visible text", () => {
    const out = splitThinkTags("<think>step 1\nstep 2</think>\nHello world!")
    expect(out.reasoning).toBe("step 1\nstep 2")
    expect(out.content).toBe("Hello world!")
    expect(out.thinking).toBe(false)
  })

  it("handles unclosed think tags while streaming", () => {
    const out = splitThinkTags("<think>pondering")
    expect(out.reasoning).toBe("pondering")
    expect(out.content).toBe("")
    expect(out.thinking).toBe(true)
  })

  it("merges explicit reasoning_content with plain content", () => {
    const out = splitThinkTags("Answer", "Reason")
    expect(out.reasoning).toBe("Reason")
    expect(out.content).toBe("Answer")
    expect(out.thinking).toBe(false)
  })
})

describe("parseSseDataLine", () => {
  it("parses content, reasoning, usage, and [DONE]", () => {
    expect(parseSseDataLine('data: {"choices":[{"delta":{"content":"hi"}}]}')).toEqual({ content: "hi" })
    expect(parseSseDataLine('data: {"choices":[{"delta":{"reasoning_content":"hmm"}}]}')).toEqual({ reasoning: "hmm" })
    expect(parseSseDataLine('data: {"usage":{"prompt_tokens":12,"completion_tokens":34}}')).toEqual({ promptTokens: 12, completionTokens: 34 })
    expect(parseSseDataLine("data: [DONE]")).toEqual({ done: true })
    expect(parseSseDataLine(": keep-alive")).toBeNull()
  })

  it("surfaces embedded API errors", () => {
    expect(parseSseDataLine('data: {"error":{"message":"boom"}}')).toEqual({ error: "boom" })
  })
})

describe("computeMetrics & buildChatBody", () => {
  it("computes TTFT and decode tok/s honestly", () => {
    const m = computeMetrics(1000, 1500, 2500, 100, 50, 200)
    expect(m.ttft_ms).toBe(500)
    expect(m.decode_tps).toBeCloseTo(50, 3)
    expect(m.total_ms).toBe(1500)
  })

  it("maps reasoningEffort=off to enable_thinking:false", () => {
    const body = buildChatBody("qwen3.8", [{ id: "1", role: "user", content: "hi", createdAt: 0 }], {
      ...DEFAULT_CHAT_PARAMS,
      systemPrompt: "Be crisp.",
      reasoningEffort: "off",
    })
    expect(body.chat_template_kwargs).toEqual({ enable_thinking: false })
    expect((body.messages as Array<{ role: string }>)[0].role).toBe("system")
  })

  it("derives concise thread titles", () => {
    expect(deriveTitle("  hello   world  ")).toBe("hello world")
    expect(deriveTitle("")).toBe("New chat")
  })
})
