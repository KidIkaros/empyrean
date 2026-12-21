// Empyrean Studio — chat playground state, SSE stream parser, thinking splitter, and timing stats.
// Persists threads in localStorage so conversations survive reloads without adding server state.

export type ChatRole = "system" | "user" | "assistant"

export interface ChatMetrics {
  ttft_ms: number | null
  decode_tps: number | null
  prompt_tokens: number | null
  completion_tokens: number | null
  total_ms: number
}

export interface ChatMessage {
  id: string
  role: ChatRole
  content: string
  reasoning?: string
  createdAt: number
  metrics?: ChatMetrics
  error?: string
}

export type ReasoningEffort = "default" | "off" | "low" | "medium" | "high"

export interface ChatParams {
  systemPrompt: string
  temperature: number
  topP: number
  maxTokens: number
  reasoningEffort: ReasoningEffort
}

export interface ChatThread {
  id: string
  title: string
  modelId: string
  messages: ChatMessage[]
  updatedAt: number
}

export const DEFAULT_CHAT_PARAMS: ChatParams = {
  systemPrompt: "",
  temperature: 0.6,
  topP: 0.95,
  maxTokens: 2048,
  reasoningEffort: "default",
}

const STORAGE_KEY = "empyrean.studio.chats.v1"
const PARAMS_KEY = "empyrean.studio.chat_params.v1"

export function makeId(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
}

export function loadThreads(): ChatThread[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed.filter((t) => t && typeof t.id === "string" && Array.isArray(t.messages))
  } catch {
    return []
  }
}

export function saveThreads(threads: ChatThread[]): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(threads.slice(0, 50)))
  } catch {
    /* storage full or disabled */
  }
}

export function loadParams(): ChatParams {
  try {
    const raw = localStorage.getItem(PARAMS_KEY)
    if (!raw) return { ...DEFAULT_CHAT_PARAMS }
    const p = JSON.parse(raw) as Partial<ChatParams>
    return {
      systemPrompt: typeof p.systemPrompt === "string" ? p.systemPrompt : DEFAULT_CHAT_PARAMS.systemPrompt,
      temperature: typeof p.temperature === "number" && Number.isFinite(p.temperature) ? p.temperature : DEFAULT_CHAT_PARAMS.temperature,
      topP: typeof p.topP === "number" && Number.isFinite(p.topP) ? p.topP : DEFAULT_CHAT_PARAMS.topP,
      maxTokens: typeof p.maxTokens === "number" && Number.isFinite(p.maxTokens) ? p.maxTokens : DEFAULT_CHAT_PARAMS.maxTokens,
      reasoningEffort: (p.reasoningEffort && ["default", "off", "low", "medium", "high"].includes(p.reasoningEffort)
        ? p.reasoningEffort
        : DEFAULT_CHAT_PARAMS.reasoningEffort),
    }
  } catch {
    return { ...DEFAULT_CHAT_PARAMS }
  }
}

export function saveParams(p: ChatParams): void {
  try {
    localStorage.setItem(PARAMS_KEY, JSON.stringify(p))
  } catch {
    /* ignore */
  }
}

export function deriveTitle(text: string): string {
  const clean = text.replace(/\s+/g, " ").trim()
  if (!clean) return "New chat"
  return clean.length > 44 ? clean.slice(0, 41) + "…" : clean
}

/** Splits inline `<think>...</think>` blocks from assistant content into reasoning + visible text.
 * Supports unclosed `<think>` while actively streaming so the Thinking drawer updates live. */
export function splitThinkTags(raw: string, explicitReasoning = ""): { reasoning: string; content: string; thinking: boolean } {
  const parts: string[] = []
  if (explicitReasoning) parts.push(explicitReasoning)

  let rest = raw
  let thinking = false
  let visible = ""

  while (rest.length > 0) {
    const start = rest.indexOf("<think>")
    if (start === -1) {
      visible += rest
      break
    }
    visible += rest.slice(0, start)
    const afterStart = rest.slice(start + 7)
    const end = afterStart.indexOf("</think>")
    if (end === -1) {
      parts.push(afterStart)
      thinking = true
      break
    }
    parts.push(afterStart.slice(0, end))
    rest = afterStart.slice(end + 8)
  }

  return {
    reasoning: parts.join("").trim(),
    content: visible.replace(/^\n+/, ""),
    thinking,
  }
}

export interface SseDelta {
  content?: string
  reasoning?: string
  promptTokens?: number
  completionTokens?: number
  done?: boolean
  error?: string
}

/** Parses one SSE `data: ...` payload line from OpenAI-compatible `/v1/chat/completions`. */
export function parseSseDataLine(line: string): SseDelta | null {
  const trimmed = line.trim()
  if (!trimmed.startsWith("data:")) return null
  const payload = trimmed.slice(5).trim()
  if (!payload) return null
  if (payload === "[DONE]") return { done: true }
  try {
    const obj = JSON.parse(payload) as {
      error?: { message?: string }
      choices?: Array<{ delta?: { content?: string | null; reasoning_content?: string | null; reasoning?: string | null } }>
      usage?: { prompt_tokens?: number; completion_tokens?: number }
    }
    if (obj.error?.message) return { error: obj.error.message }
    const delta = obj.choices?.[0]?.delta
    const out: SseDelta = {}
    if (typeof delta?.content === "string" && delta.content.length > 0) out.content = delta.content
    const r = delta?.reasoning_content ?? delta?.reasoning
    if (typeof r === "string" && r.length > 0) out.reasoning = r
    if (obj.usage) {
      if (typeof obj.usage.prompt_tokens === "number") out.promptTokens = obj.usage.prompt_tokens
      if (typeof obj.usage.completion_tokens === "number") out.completionTokens = obj.usage.completion_tokens
    }
    return out
  } catch {
    return null
  }
}

/** Builds a clean request payload for `/v1/chat/completions`. */
export function buildChatBody(modelId: string, messages: ChatMessage[], params: ChatParams): Record<string, unknown> {
  const apiMsgs: Array<{ role: ChatRole; content: string }> = []
  if (params.systemPrompt.trim()) {
    apiMsgs.push({ role: "system", content: params.systemPrompt.trim() })
  }
  for (const m of messages) {
    if (m.error && !m.content) continue
    apiMsgs.push({ role: m.role, content: m.content })
  }
  const body: Record<string, unknown> = {
    model: modelId,
    messages: apiMsgs,
    stream: true,
    stream_options: { include_usage: true },
    temperature: params.temperature,
    top_p: params.topP,
    max_tokens: params.maxTokens,
  }
  if (params.reasoningEffort === "off") {
    body.chat_template_kwargs = { enable_thinking: false }
  } else if (params.reasoningEffort !== "default") {
    body.reasoning_effort = params.reasoningEffort
  }
  return body
}

/** Computes honest client-observed decode speed and TTFT from streaming timestamps. */
export function computeMetrics(
  startedAt: number,
  firstTokenAt: number | null,
  finishedAt: number,
  promptTokens: number | null,
  completionTokens: number | null,
  approxChars: number,
): ChatMetrics {
  const totalMs = Math.max(0, finishedAt - startedAt)
  const ttftMs = firstTokenAt !== null ? Math.max(0, firstTokenAt - startedAt) : null
  const toks = completionTokens !== null && completionTokens > 0
    ? completionTokens
    : approxChars > 0
      ? Math.max(1, Math.round(approxChars / 4))
      : null
  let decodeTps: number | null = null
  if (toks !== null && firstTokenAt !== null) {
    const genSec = (finishedAt - firstTokenAt) / 1000
    if (genSec >= 0.05) decodeTps = toks / genSec
  }
  return {
    ttft_ms: ttftMs,
    decode_tps: decodeTps,
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    total_ms: totalMs,
  }
}

export function hermesCommandFor(origin: string, modelId: string): string {
  const base = origin.replace(/\/+$/, "") + "/v1"
  return `hermes chat --provider custom --base-url ${base} --api-key local -m ${modelId}`
}

export function curlCommandFor(origin: string, modelId: string): string {
  const base = origin.replace(/\/+$/, "") + "/v1"
  return `curl ${base}/chat/completions -H "Content-Type: application/json" -d '{"model":"${modelId}","messages":[{"role":"user","content":"Hello"}]}'`
}
