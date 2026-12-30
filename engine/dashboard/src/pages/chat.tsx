// Empyrean Studio — interactive streaming Chat Playground against any fleet model.
import { useEffect, useMemo, useRef, useState } from "react"
import {
  Bot,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  HardDrive,
  Loader2,
  MessageSquarePlus,
  Send,
  SlidersHorizontal,
  Square,
  Trash2,
  User,
  Zap,
} from "lucide-react"
import { StateDot, stateOf } from "@/components/bits"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { ModelActions } from "@/components/model-actions"
import type { FleetModel } from "@/lib/api"
import {
  buildChatBody,
  computeMetrics,
  curlCommandFor,
  deriveTitle,
  hermesCommandFor,
  loadParams,
  loadThreads,
  makeId,
  parseSseDataLine,
  saveParams,
  saveThreads,
  splitThinkTags,
  type ChatMessage,
  type ChatParams,
  type ChatThread,
  type ReasoningEffort,
} from "@/lib/chat"
import { fBytes } from "@/lib/format"
import { storageLabel, storageTierOf } from "@/lib/hub"
import { displayNameOf } from "@/lib/names"
import { fleet as fleetScope, useScope } from "@/lib/store"
import { chatHref } from "@/lib/ui"
import { cn } from "@/lib/utils"

function CopyBtn({ text, label }: { text: string; label?: string }) {
  const [done, setDone] = useState(false)
  return (
    <button
      type="button"
      data-sakuga="copy"
      title={label ?? "Copy"}
      aria-label={label ?? "Copy"}
      className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
      onClick={() => {
        const fin = () => {
          setDone(true)
          window.setTimeout(() => setDone(false), 1200)
        }
        if (navigator.clipboard?.writeText) navigator.clipboard.writeText(text).then(fin, fin)
        else fin()
      }}
    >
      {done ? <Check className="size-3 text-ok" /> : <Copy className="size-3" />}
      {label ? <span>{done ? "Copied" : label}</span> : null}
    </button>
  )
}

function renderInline(line: string, keyPrefix: string) {
  const parts = line.split(/(`[^`]+`|\*\*[^*]+\*\*)/g)
  return parts.map((p, idx) => {
    const k = `${keyPrefix}-${idx}`
    if (p.startsWith("`") && p.endsWith("`") && p.length > 2) {
      return (
        <code key={k} className="rounded bg-muted px-1 py-0.5 font-mono text-[0.88em]">
          {p.slice(1, -1)}
        </code>
      )
    }
    if (p.startsWith("**") && p.endsWith("**") && p.length > 4) {
      return <strong key={k} className="font-semibold text-foreground">{p.slice(2, -2)}</strong>
    }
    return <span key={k}>{p}</span>
  })
}

/** Lightweight, zero-dependency markdown renderer for code fences, inline code, bold, and text. */
function MessageBody({ text }: { text: string }) {
  const blocks = useMemo(() => {
    const out: Array<{ kind: "text" | "code"; lang?: string; body: string }> = []
    const re = /```([a-zA-Z0-9_+-]*)\n?([\s\S]*?)```/g
    let last = 0
    let m: RegExpExecArray | null
    while ((m = re.exec(text)) !== null) {
      if (m.index > last) out.push({ kind: "text", body: text.slice(last, m.index) })
      out.push({ kind: "code", lang: m[1] || "text", body: m[2].replace(/\n$/, "") })
      last = m.index + m[0].length
    }
    if (last < text.length) out.push({ kind: "text", body: text.slice(last) })
    return out
  }, [text])

  if (!text) return null
  return (
    <div className="flex flex-col gap-2 text-sm leading-6">
      {blocks.map((b, i) =>
        b.kind === "code" ? (
          <div key={i} className="overflow-hidden rounded-lg border bg-background/70">
            <div className="flex items-center justify-between border-b bg-muted/40 px-3 py-1">
              <span className="font-mono text-[11px] text-muted-foreground">{b.lang}</span>
              <CopyBtn text={b.body} label="Copy" />
            </div>
            <pre className="overflow-x-auto p-3 font-mono text-xs leading-5">
              <code>{b.body}</code>
            </pre>
          </div>
        ) : (
          <div key={i} className="whitespace-pre-wrap break-words">
            {b.body.split("\n").map((line, li, arr) => (
              <span key={li}>
                {renderInline(line, `${i}-${li}`)}
                {li < arr.length - 1 ? "\n" : null}
              </span>
            ))}
          </div>
        ),
      )}
    </div>
  )
}

function ThinkingBlock({ reasoning, active }: { reasoning: string; active: boolean }) {
  const [open, setOpen] = useState(active)
  useEffect(() => {
    if (active) setOpen(true)
  }, [active])
  if (!reasoning) return null
  return (
    <div className="mb-2 overflow-hidden rounded-lg border border-border/70 bg-muted/25">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className="flex w-full items-center gap-1.5 px-2.5 py-1.5 text-left text-xs font-medium text-muted-foreground hover:text-foreground"
      >
        {open ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
        <span>{active ? "Thinking…" : "Thought process"}</span>
        <span className="num ml-auto text-[11px] opacity-70">{reasoning.length} chars</span>
      </button>
      {open && (
        <div className="max-h-60 overflow-y-auto border-t border-border/50 px-3 py-2 font-mono text-xs leading-5 whitespace-pre-wrap text-muted-foreground">
          {reasoning}
        </div>
      )}
    </div>
  )
}

export function ChatPage({ initialModel }: { initialModel: string | null }) {
  const scope = useScope(fleetScope)
  const models: FleetModel[] = useMemo(
    () => (scope.live?.models ?? []).filter((m) => m.adapter !== true),
    [scope.live?.models],
  )

  const [threads, setThreads] = useState<ChatThread[]>(() => loadThreads())
  const [activeId, setActiveId] = useState<string | null>(() => {
    const existing = loadThreads()
    return existing[0]?.id ?? null
  })
  const [selectedModel, setSelectedModel] = useState<string>(() => initialModel ?? "")
  const [params, setParams] = useState<ChatParams>(() => loadParams())
  const [showParams, setShowParams] = useState(false)
  const [input, setInput] = useState("")
  const [streaming, setStreaming] = useState(false)
  const [liveThinking, setLiveThinking] = useState(false)
  const [globalError, setGlobalError] = useState<string | null>(null)
  const abortRef = useRef<AbortController | null>(null)
  const endRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    saveThreads(threads)
  }, [threads])

  useEffect(() => {
    saveParams(params)
  }, [params])

  useEffect(() => {
    if (initialModel && initialModel !== selectedModel) {
      setSelectedModel(initialModel)
    }
  }, [initialModel])

  useEffect(() => {
    if (selectedModel) return
    const resident = models.find((m) => m.state === "resident")
    const fallback = resident ?? models[0]
    if (fallback) setSelectedModel(fallback.id)
  }, [models, selectedModel])

  const activeThread = useMemo(
    () => threads.find((t) => t.id === activeId) ?? null,
    [threads, activeId],
  )
  const currentModel = useMemo(
    () => models.find((m) => m.id === selectedModel),
    [models, selectedModel],
  )
  const loadedOthers = useMemo(
    () => models.filter((m) => m.id !== selectedModel && m.state === "resident"),
    [models, selectedModel],
  )
  const otherActiveWork = useMemo(
    () => models.reduce((a, m) => a + (m.id === selectedModel ? 0 : (m.in_flight ?? 0) + (m.waiting ?? 0)), 0),
    [models, selectedModel],
  )
  const switchingAway = !!currentModel && currentModel.state !== "resident" && loadedOthers.length > 0
  const switchBlocked = switchingAway && otherActiveWork > 0

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: streaming ? "auto" : "smooth", block: "end" })
  }, [activeThread?.messages.length, streaming])

  const startNewThread = () => {
    if (streaming) abortRef.current?.abort()
    const id = makeId()
    const thread: ChatThread = {
      id,
      title: "New chat",
      modelId: selectedModel,
      messages: [],
      updatedAt: Date.now(),
    }
    setThreads((prev) => [thread, ...prev])
    setActiveId(id)
    setGlobalError(null)
  }

  const deleteThread = (id: string) => {
    setThreads((prev) => {
      const next = prev.filter((t) => t.id !== id)
      if (activeId === id) setActiveId(next[0]?.id ?? null)
      return next
    })
  }

  const sendMessage = async () => {
    const prompt = input.trim()
    if (!prompt || streaming) return
    if (!selectedModel) {
      setGlobalError("Select a model first.")
      return
    }
    if (switchBlocked) {
      setGlobalError("Another model has active work. Wait for it to finish before switching models.")
      return
    }
    setGlobalError(null)
    setInput("")

    const userMsg: ChatMessage = {
      id: makeId(),
      role: "user",
      content: prompt,
      createdAt: Date.now(),
    }
    const asstId = makeId()
    const asstMsg: ChatMessage = {
      id: asstId,
      role: "assistant",
      content: "",
      reasoning: "",
      createdAt: Date.now(),
    }

    let threadId = activeId
    let historyForApi: ChatMessage[] = []
    if (!threadId || !threads.some((t) => t.id === threadId)) {
      threadId = makeId()
      const fresh: ChatThread = {
        id: threadId,
        title: deriveTitle(prompt),
        modelId: selectedModel,
        messages: [userMsg, asstMsg],
        updatedAt: Date.now(),
      }
      historyForApi = [userMsg]
      setThreads((prev) => [fresh, ...prev])
      setActiveId(threadId)
    } else {
      const existing = threads.find((t) => t.id === threadId)!
      historyForApi = [...existing.messages, userMsg]
      setThreads((prev) =>
        prev.map((t) =>
          t.id === threadId
            ? {
                ...t,
                title: t.messages.length === 0 ? deriveTitle(prompt) : t.title,
                modelId: selectedModel,
                messages: [...t.messages, userMsg, asstMsg],
                updatedAt: Date.now(),
              }
            : t,
        ),
      )
    }

    const controller = new AbortController()
    abortRef.current = controller
    setStreaming(true)
    setLiveThinking(false)

    const startedAt = performance.now()
    let firstTokenAt: number | null = null
    let rawContent = ""
    let rawReasoning = ""
    let promptTokens: number | null = null
    let completionTokens: number | null = null

    const patchAssistant = (patch: Partial<ChatMessage>) => {
      setThreads((prev) =>
        prev.map((t) =>
          t.id === threadId
            ? {
                ...t,
                updatedAt: Date.now(),
                messages: t.messages.map((m) => (m.id === asstId ? { ...m, ...patch } : m)),
              }
            : t,
        ),
      )
    }

    try {
      const resp = await fetch(new URL("/v1/chat/completions", location.origin), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(buildChatBody(selectedModel, historyForApi, params)),
        signal: controller.signal,
      })

      if (!resp.ok) {
        let msg = `${resp.status} ${resp.statusText}`
        try {
          const j = (await resp.json()) as { error?: { message?: string } }
          if (j?.error?.message) msg = j.error.message
        } catch {
          /* plain text */
        }
        patchAssistant({ error: msg })
        return
      }

      if (!resp.body) {
        patchAssistant({ error: "No response stream received." })
        return
      }

      const reader = resp.body.getReader()
      const decoder = new TextDecoder()
      let buffer = ""

      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        const lines = buffer.split("\n")
        buffer = lines.pop() ?? ""

        for (const line of lines) {
          const d = parseSseDataLine(line)
          if (!d) continue
          if (d.error) throw new Error(d.error)
          if (d.promptTokens !== undefined) promptTokens = d.promptTokens
          if (d.completionTokens !== undefined) completionTokens = d.completionTokens
          if (d.reasoning) {
            if (firstTokenAt === null) firstTokenAt = performance.now()
            rawReasoning += d.reasoning
          }
          if (d.content) {
            if (firstTokenAt === null) firstTokenAt = performance.now()
            rawContent += d.content
          }
          if (d.content || d.reasoning) {
            const split = splitThinkTags(rawContent, rawReasoning)
            setLiveThinking(split.thinking || (!!d.reasoning && !rawContent))
            patchAssistant({ content: split.content, reasoning: split.reasoning })
          }
        }
      }

      const finishedAt = performance.now()
      const finalSplit = splitThinkTags(rawContent, rawReasoning)
      const metrics = computeMetrics(
        startedAt,
        firstTokenAt,
        finishedAt,
        promptTokens,
        completionTokens,
        rawContent.length + rawReasoning.length,
      )
      patchAssistant({
        content: finalSplit.content,
        reasoning: finalSplit.reasoning,
        metrics,
      })
    } catch (e) {
      if (e instanceof Error && e.name === "AbortError") {
        const finishedAt = performance.now()
        const finalSplit = splitThinkTags(rawContent, rawReasoning)
        patchAssistant({
          content: finalSplit.content,
          reasoning: finalSplit.reasoning,
          metrics: computeMetrics(
            startedAt,
            firstTokenAt,
            finishedAt,
            promptTokens,
            completionTokens,
            rawContent.length + rawReasoning.length,
          ),
        })
      } else {
        patchAssistant({ error: e instanceof Error ? e.message : String(e) })
      }
    } finally {
      setStreaming(false)
      setLiveThinking(false)
      abortRef.current = null
    }
  }

  const tier = currentModel ? storageTierOf(currentModel) : "unknown"
  const tierInfo = storageLabel(tier)
  const lp = currentModel?.load_progress
  const lpPct = lp?.read_bytes && lp?.total_bytes ? Math.min(100, Math.round((lp.read_bytes / lp.total_bytes) * 100)) : null

  return (
    <div className="flex h-[calc(100dvh-3.25rem)] min-h-0">
      {/* Thread list */}
      <aside className="hidden w-60 shrink-0 flex-col border-r bg-sidebar/50 lg:flex">
        <div className="flex items-center justify-between border-b p-3">
          <span className="text-xs font-medium tracking-wide text-muted-foreground uppercase">Chats</span>
          <Button size="xs" variant="outline" onClick={startNewThread}>
            <MessageSquarePlus className="size-3.5" />
            New
          </Button>
        </div>
        <div className="flex-1 overflow-y-auto p-2">
          {threads.length === 0 ? (
            <div className="px-2 py-6 text-center text-xs text-muted-foreground">
              No chats yet. Start typing to begin.
            </div>
          ) : (
            <div className="flex flex-col gap-1">
              {threads.map((t) => (
                <div
                  key={t.id}
                  className={cn(
                    "group flex items-center gap-1 rounded-lg px-2.5 py-2 text-xs transition-colors",
                    t.id === activeId ? "bg-accent text-foreground" : "text-muted-foreground hover:bg-accent/50 hover:text-foreground",
                  )}
                >
                  <button
                    type="button"
                    aria-current={t.id === activeId ? "true" : undefined}
                    className="min-w-0 flex-1 truncate text-left"
                    onClick={() => {
                      setActiveId(t.id)
                      if (t.modelId && models.some((m) => m.id === t.modelId)) setSelectedModel(t.modelId)
                    }}
                  >
                    {t.title}
                  </button>
                  <button
                    type="button"
                    aria-label="Delete chat"
                    className="opacity-0 transition-opacity hover:text-bad group-hover:opacity-100"
                    onClick={() => deleteThread(t.id)}
                  >
                    <Trash2 className="size-3.5" />
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      </aside>

      {/* Main chat column */}
      <div className="flex min-w-0 flex-1 flex-col">
        {/* Top model selector & controls */}
        <div className="flex flex-wrap items-center gap-2 border-b bg-card/40 px-4 py-2.5">
          <div className="flex min-w-0 flex-1 items-center gap-2">
            {currentModel && <StateDot state={currentModel.state} busy={(currentModel.in_flight ?? 0) > 0} />}
            <select
              aria-label="Select model"
              value={selectedModel}
              onChange={(e) => {
                setSelectedModel(e.target.value)
                location.hash = chatHref(e.target.value)
              }}
              className="h-8 min-w-0 max-w-sm rounded-md border bg-background px-2.5 text-sm font-medium focus:outline-none focus:ring-2 focus:ring-ring"
            >
              {models.length === 0 && <option value="">No models available</option>}
              {models.map((m) => (
                <option key={m.id} value={m.id}>
                  {displayNameOf(m)} [{stateOf(m.state).label}]
                </option>
              ))}
            </select>
            {currentModel && (
              <span
                title={tierInfo.hint}
                className={cn(
                  "inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] font-medium",
                  tier === "nvme" ? "border-ok/40 bg-ok/10 text-ok" : "border-warn/40 bg-warn/10 text-warn",
                )}
              >
                {tier === "nvme" ? <Zap className="size-3" /> : <HardDrive className="size-3" />}
                {tierInfo.label}
              </span>
            )}
          </div>
          <div className="flex items-center gap-1.5">
            {currentModel && <ModelActions model={currentModel} compact />}
            <Button size="sm" variant="outline" className="lg:hidden" onClick={startNewThread}>
              <MessageSquarePlus className="size-3.5" />
            </Button>
            <Button
              size="sm"
              variant={showParams ? "secondary" : "outline"}
              onClick={() => setShowParams(!showParams)}
            >
              <SlidersHorizontal className="size-3.5" />
              <span className="hidden sm:inline">Parameters</span>
            </Button>
          </div>
        </div>

        {/* Loading status banner so cold loads are transparent */}
        {currentModel?.state === "loading" && (
          <div className="flex items-center gap-2 border-b border-primary/30 bg-primary/10 px-4 py-2 text-xs">
            <Loader2 className="size-3.5 animate-spin text-primary" />
            <span className="font-medium">Loading {displayNameOf(currentModel)}</span>
            <span className="text-muted-foreground">
              {lp?.phase ?? "preparing"}
              {lp?.read_bytes && lp?.total_bytes
                ? ` · ${fBytes(lp.read_bytes)} / ${fBytes(lp.total_bytes)} (${lpPct}%)`
                : ""}
              {tier === "usb" ? " · USB SSD cold load takes longer than NVMe" : ""}
            </span>
          </div>
        )}

        {switchingAway && (
          <div className={cn(
            "border-b px-4 py-2 text-xs",
            switchBlocked ? "border-warn/45 bg-warn/10 text-warn" : "border-border/70 bg-muted/40 text-muted-foreground",
          )}>
            <div className="font-medium">
              {switchBlocked
                ? `Wait for active work before switching to ${displayNameOf(currentModel!)}`
                : `Sending will ask the fleet to load ${displayNameOf(currentModel!)}`}
            </div>
            <div className="mt-0.5 leading-relaxed">
              {switchBlocked
                ? `${otherActiveWork} request${otherActiveWork === 1 ? " is" : "s are"} in flight or waiting on another loaded model. Sending is paused so that work is not interrupted.`
                : "Loaded models may stop to make room. Open chats and other apps using them can pause."}
            </div>
          </div>
        )}

        {globalError && (
          <div className="border-b border-bad/40 bg-bad/10 px-4 py-2 text-xs text-bad">{globalError}</div>
        )}

        {/* Messages */}
        <div className="flex-1 overflow-y-auto px-4 py-5 md:px-6">
          {!activeThread || activeThread.messages.length === 0 ? (
            <div className="mx-auto flex h-full max-w-2xl flex-col items-center justify-center gap-3 text-center">
              <div className="flex size-12 items-center justify-center rounded-2xl border border-primary/30 bg-primary/10 text-primary">
                <Bot className="size-6" />
              </div>
              <h2 className="text-lg font-semibold tracking-tight">Empyrean Studio Chat</h2>
              <p className="max-w-md text-sm text-muted-foreground">
                {currentModel
                  ? `Ready to chat with ${displayNameOf(currentModel)}. Sending a message loads it automatically on demand — no pinning, no API key required.`
                  : "Pick a model above to start chatting."}
              </p>
              <div className="mt-2 flex flex-wrap justify-center gap-2">
                {[
                  "Write a concise Python function to check if a number is prime.",
                  "Explain speculative decoding in 3 crisp bullet points.",
                  "Compare NVMe vs USB SSD cold-load speeds for 20 GB weights.",
                ].map((s) => (
                  <button
                    key={s}
                    type="button"
                    onClick={() => setInput(s)}
                    className="rounded-lg border bg-card px-3 py-1.5 text-left text-xs text-muted-foreground transition-colors hover:border-primary/40 hover:text-foreground"
                  >
                    {s}
                  </button>
                ))}
              </div>
            </div>
          ) : (
            <div className="mx-auto flex max-w-3xl flex-col gap-5">
              {activeThread.messages.map((m, idx) => {
                const isLastAsst = streaming && idx === activeThread.messages.length - 1 && m.role === "assistant"
                return (
                  <div key={m.id} className={cn("flex gap-3", m.role === "user" && "justify-end")}>
                    {m.role !== "user" && (
                      <div className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-lg border bg-card text-primary">
                        <Bot className="size-4" />
                      </div>
                    )}
                    <div
                      className={cn(
                        "min-w-0 max-w-[88%] rounded-xl px-3.5 py-2.5",
                        m.role === "user"
                          ? "bg-primary text-primary-foreground"
                          : "border bg-card text-card-foreground",
                      )}
                    >
                      {m.role === "assistant" && m.reasoning && (
                        <ThinkingBlock reasoning={m.reasoning} active={isLastAsst && liveThinking} />
                      )}
                      {m.error ? (
                        <div className="text-xs text-bad">{m.error}</div>
                      ) : m.role === "user" ? (
                        <div className="whitespace-pre-wrap break-words text-sm leading-6">{m.content}</div>
                      ) : m.content ? (
                        <MessageBody text={m.content} />
                      ) : isLastAsst ? (
                        <div className="flex items-center gap-2 text-xs text-muted-foreground">
                          <Loader2 className="size-3.5 animate-spin text-primary" />
                          {currentModel?.state === "loading" ? "Loading model into VRAM…" : "Generating…"}
                        </div>
                      ) : null}

                      {m.role === "assistant" && m.metrics && (
                        <div className="num mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-border/50 pt-1.5 font-mono text-[11px] text-muted-foreground">
                          {m.metrics.ttft_ms !== null && (
                            <span>
                              TTFT {m.metrics.ttft_ms >= 1000 ? `${(m.metrics.ttft_ms / 1000).toFixed(2)}s` : `${Math.round(m.metrics.ttft_ms)}ms`}
                            </span>
                          )}
                          {m.metrics.decode_tps !== null && (
                            <span className="font-medium text-foreground">{m.metrics.decode_tps.toFixed(1)} tok/s</span>
                          )}
                          {m.metrics.prompt_tokens !== null && <span>{m.metrics.prompt_tokens} in</span>}
                          {m.metrics.completion_tokens !== null && <span>{m.metrics.completion_tokens} out</span>}
                          {m.content && <CopyBtn text={m.content} label="Copy" />}
                        </div>
                      )}
                    </div>
                    {m.role === "user" && (
                      <div className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-lg border bg-secondary text-foreground">
                        <User className="size-4" />
                      </div>
                    )}
                  </div>
                )
              })}
              <div ref={endRef} />
            </div>
          )}
        </div>

        {/* Composer */}
        <div className="border-t bg-card/50 p-3 md:px-6">
          <form
            className="mx-auto flex max-w-3xl items-end gap-2"
            onSubmit={(e) => {
              e.preventDefault()
              void sendMessage()
            }}
          >
            <textarea
              rows={2}
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault()
                  void sendMessage()
                }
              }}
              placeholder={currentModel ? `Message ${displayNameOf(currentModel)}… (Enter to send, Shift+Enter for newline)` : "Select a model…"}
              className="min-h-11 max-h-48 flex-1 resize-y rounded-xl border bg-background px-3.5 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-ring"
            />
            {streaming ? (
              <Button type="button" variant="destructive" className="h-11 px-4" onClick={() => abortRef.current?.abort()}>
                <Square className="size-4" />
                Stop
              </Button>
            ) : (
              <Button type="submit" className="h-11 px-4" disabled={!input.trim() || !selectedModel || switchBlocked} title={switchBlocked ? "Wait for active requests on the loaded model to finish" : undefined}>
                <Send className="size-4" />
                Send
              </Button>
            )}
          </form>
        </div>
      </div>

      {/* Right-hand parameters & client snippets */}
      {showParams && (
        <aside className="flex w-72 shrink-0 flex-col gap-4 overflow-y-auto border-l bg-sidebar/40 p-4">
          <div className="text-xs font-medium tracking-wide text-muted-foreground uppercase">Parameters</div>
          <label className="flex flex-col gap-1 text-xs">
            <span className="text-muted-foreground">System prompt</span>
            <textarea
              rows={4}
              value={params.systemPrompt}
              onChange={(e) => setParams({ ...params, systemPrompt: e.target.value })}
              placeholder="Optional system instruction…"
              className="rounded-md border bg-background p-2 text-xs focus:outline-none focus:ring-2 focus:ring-ring"
            />
          </label>
          <label className="flex flex-col gap-1 text-xs">
            <div className="flex justify-between">
              <span className="text-muted-foreground">Temperature</span>
              <span className="num font-mono">{params.temperature.toFixed(2)}</span>
            </div>
            <input
              type="range"
              min={0}
              max={2}
              step={0.05}
              value={params.temperature}
              onChange={(e) => setParams({ ...params, temperature: Number(e.target.value) })}
              className="accent-primary"
            />
          </label>
          <label className="flex flex-col gap-1 text-xs">
            <div className="flex justify-between">
              <span className="text-muted-foreground">Top-P</span>
              <span className="num font-mono">{params.topP.toFixed(2)}</span>
            </div>
            <input
              type="range"
              min={0.05}
              max={1}
              step={0.05}
              value={params.topP}
              onChange={(e) => setParams({ ...params, topP: Number(e.target.value) })}
              className="accent-primary"
            />
          </label>
          <label className="flex flex-col gap-1 text-xs">
            <span className="text-muted-foreground">Max tokens</span>
            <Input
              type="number"
              min={16}
              max={65536}
              value={params.maxTokens}
              onChange={(e) => setParams({ ...params, maxTokens: Math.max(16, Number(e.target.value) || 2048) })}
              className="h-8 font-mono text-xs"
            />
          </label>
          <label className="flex flex-col gap-1 text-xs">
            <span className="text-muted-foreground">Reasoning / Thinking</span>
            <select
              value={params.reasoningEffort}
              onChange={(e) => setParams({ ...params, reasoningEffort: e.target.value as ReasoningEffort })}
              className="h-8 rounded-md border bg-background px-2 text-xs focus:outline-none focus:ring-2 focus:ring-ring"
            >
              <option value="default">Model default</option>
              <option value="off">Off (fastest)</option>
              <option value="low">Low</option>
              <option value="medium">Medium</option>
              <option value="high">High</option>
            </select>
          </label>

          {selectedModel && (
            <div className="mt-2 flex flex-col gap-2 border-t pt-3">
              <div className="text-xs font-medium tracking-wide text-muted-foreground uppercase">Use in CLI / Hermes</div>
              <div className="rounded-md border bg-background/70 p-2">
                <div className="mb-1 flex items-center justify-between text-[11px] text-muted-foreground">
                  <span>Hermes (omh)</span>
                  <CopyBtn text={hermesCommandFor(location.origin, selectedModel)} label="Copy" />
                </div>
                <code className="block break-all font-mono text-[10px] leading-4 text-muted-foreground">
                  {hermesCommandFor(location.origin, selectedModel)}
                </code>
              </div>
              <div className="rounded-md border bg-background/70 p-2">
                <div className="mb-1 flex items-center justify-between text-[11px] text-muted-foreground">
                  <span>curl</span>
                  <CopyBtn text={curlCommandFor(location.origin, selectedModel)} label="Copy" />
                </div>
                <code className="block break-all font-mono text-[10px] leading-4 text-muted-foreground">
                  {curlCommandFor(location.origin, selectedModel)}
                </code>
              </div>
            </div>
          )}
        </aside>
      )}
    </div>
  )
}
