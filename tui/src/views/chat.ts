import { createStateStore, type Spec } from "@json-render/core"
import {
  createMarkdown,
  drawBox,
  drawLines,
  type Frame,
  type Line,
  type Rect,
  ScrollArea,
  split,
  Textarea,
  text,
  truncate,
} from "tui"
import { type RadTuiUserConfig } from "../config.ts"
import { buildGenUiSystemPrompt } from "../genui/catalog.ts"
import {
  createGenUiStreamState,
  type GenUiStreamState,
  type RenderedAction,
  renderGenUiSpec,
} from "../genui/renderer.ts"
import { formatGiB, getLocalProbeHost, resolveBindHost, streamChatCompletion, type TelemetrySnapshot } from "../system.ts"
import { emptyFlame, tokens } from "../theme.ts"
import { renderSemanticButton } from "../ui.ts"

export interface ChatMessage {
  role: "user" | "assistant"
  content: string
  meta?: string
}

export interface ChatState {
  messages: ChatMessage[]
  draft: string
  /** pinned model for this session — set when the operator enters chat through a
   * specific row (the fleet routes by the request's model field, cold-loading on
   * demand). Empty follows the resident model, the original behavior. */
  modelOverride: string
  streaming: boolean
  reasoningEffort: '' | 'low' | 'medium' | 'high'
  abortCtrl: AbortController | null
  streamState: GenUiStreamState | null
  lastSpecState: GenUiStreamState | null
  actionFocusIdx: number
  lastRenderedActions: RenderedAction[]
  lastStats: string
  markdown: ReturnType<typeof createMarkdown> | null
}

export function createInitialChatState(): ChatState {
  return {
    messages: [],
    modelOverride: "",
    draft: "",
    streaming: false,
    /* "" means the server/model default; the user cycles low/medium/high with e.
     * reasoning models can otherwise burn the entire budget thinking and reply empty */
    reasoningEffort: "" as "" | "low" | "medium" | "high",
    abortCtrl: null,
    streamState: null,
    lastSpecState: null,
    actionFocusIdx: 0,
    lastRenderedActions: [],
    lastStats: "Ready",
    markdown: null,
  }
}

export function sendChatMessage(
  st: ChatState,
  tel: TelemetrySnapshot,
  cfg: RadTuiUserConfig,
  promptText: string,
  onRedraw: () => void,
): void {
  const trimmed = promptText.trim()
  if (!trimmed || st.streaming) return
  if (!tel.apiReady || !tel.loadedModelId) {
    st.messages.push({ role: "user", content: trimmed })
    st.messages.push({
      role: "assistant",
      content: "No model is running yet. Press `s` to start Qwen 3.8 27B now, or `Esc` to pick a model.",
    })
    onRedraw()
    return
  }

  st.messages.push({ role: "user", content: trimmed })
  const assistantMsg: ChatMessage = { role: "assistant", content: "" }
  st.messages.push(assistantMsg)
  st.streaming = true
  st.abortCtrl = new AbortController()
  st.lastStats = "Thinking..."

  const streamState = createGenUiStreamState({
    vramUsedGiB: Number((tel.vramUsedBytes / 1024 ** 3).toFixed(2)),
    loadedModel: tel.loadedModelId,
    bindMode: cfg.bindMode,
  })
  st.streamState = streamState

  const liveSummary = [
    `Model: ${tel.loadedModelId} (ctx ${tel.loadedMaxCtx || cfg.ctxOverride || 65536})`,
    `VRAM: ${formatGiB(tel.vramUsedBytes)} / ${formatGiB(tel.vramTotalBytes)}`,
    `Tailscale: ${tel.tailscaleOnline ? `UP (${tel.tailscaleIp})` : "offline"}, LAN: ${tel.lanIp}, Port: ${tel.serverPort || cfg.port}`,
  ].join("\n")

  const apiMessages: Array<{ role: "system" | "user" | "assistant"; content: string }> = []
  if (cfg.genUiEnabled) {
    apiMessages.push({ role: "system", content: buildGenUiSystemPrompt(liveSummary) })
  }
  for (const m of st.messages.slice(0, -1)) {
    apiMessages.push({ role: m.role, content: m.content })
  }

  const probeHost = getLocalProbeHost(tel.serverRunning ? tel.serverHost : resolveBindHost(cfg.bindMode, tel))
  const baseUrl = `http://${probeHost}:${tel.serverPort || cfg.port}/v1`
  const reasoning = st.reasoningEffort || (tel.loadedModelId.includes("qwen3.8") ? "medium" : undefined)

  streamChatCompletion(
    {
      baseUrl,
      apiKey: cfg.apiKey,
      model: st.modelOverride || tel.loadedModelId,
      messages: apiMessages,
      reasoningEffort: reasoning,
      signal: st.abortCtrl.signal,
    },
    {
      onDelta: (chunk) => {
        if (cfg.genUiEnabled) {
          streamState.parser.push(chunk)
          assistantMsg.content = streamState.prose
          if (streamState.hasSpec) {
            st.lastSpecState = streamState
          }
        } else {
          assistantMsg.content += chunk
        }
        onRedraw()
      },
      onDone: (stats) => {
        if (cfg.genUiEnabled) {
          streamState.parser.flush()
          assistantMsg.content = streamState.prose || assistantMsg.content
          if (streamState.hasSpec) st.lastSpecState = streamState
        }
        st.streaming = false
        st.abortCtrl = null
        /* the silent failure this guards: a reasoning model can spend the whole token
         * budget thinking and produce an empty reply. An empty bubble reads as a broken
         * server — the truth is a budget/effort interaction the user can act on */
        if (!assistantMsg.content.trim() && stats.reasoningTokens > 0) {
          assistantMsg.content = `(the model spent all ${stats.reasoningTokens} tokens reasoning and produced no reply — press ctrl+r to lower reasoning effort, or ask again with a tighter question)`
        }
        const reasonPart = stats.reasoningTokens > 0 ? ` · ${stats.reasoningTokens} reasoning` : ""
        const summary = `${Math.round(stats.ttftMs)}ms first token · ${stats.tokPerSec.toFixed(1)} tok/s${reasonPart}`
        assistantMsg.meta = summary
        st.lastStats = summary
        onRedraw()
      },
      onError: (err) => {
        st.streaming = false
        st.abortCtrl = null
        assistantMsg.content += `\n\n[Error: ${err}]`
        st.lastStats = `Error: ${err}`
        onRedraw()
      },
    },
  )
}

export interface ChatViewHandlers {
  onAction?: (action: RenderedAction) => void
  onToggleVisualCards?: () => void
}

export function renderChatView(
  frame: Frame,
  rect: Rect,
  st: ChatState,
  tel: TelemetrySnapshot,
  cfg: RadTuiUserConfig,
  onRedraw: () => void,
  handlers: ChatViewHandlers = {},
): void {
  st.markdown ??= createMarkdown(frame.styles, frame.theme)
  const md = st.markdown

  if (!tel.apiReady && st.messages.length === 0) {
    const children = ["chat-empty"]
    const elements: Spec["elements"] = {
      "chat-empty-root": { type: "Stack", props: { direction: "vertical", gap: 0 }, children },
      "chat-empty": {
        type: "AlertBanner",
        props: {
          title: tel.serverRunning ? "Starting Your Model..." : "No AI Model Running Yet",
          message: tel.serverRunning
            ? "Your model is still loading into GPU memory. Chat will become ready automatically in a few seconds."
            : "Start the recommended Qwen 3.8 27B model now, or use the numbered tabs to pick another model.",
          severity: tel.serverRunning ? "warning" : "info",
        },
      },
    }
    if (!tel.serverRunning) {
      children.push("chat-start-button")
      elements["chat-start-button"] = {
        type: "ActionButton",
        props: { label: "Start Qwen 3.8", action: "start_preset", params: { preset: "qwen38" }, tone: "primary" },
      }
    }
    const noticeSpec: Spec = { root: "chat-empty-root", elements }
    const [boxRect] = split(rect, "rows", [6, -1])
    if (boxRect) {
      renderGenUiSpec({
        spec: noticeSpec,
        store: createStateStore({}),
        frame,
        rect: boxRect,
        idPrefix: "chat-empty",
        onAction: handlers.onAction,
      })
    }
    return
  }

  const hasGenUiPanel = cfg.genUiEnabled && st.lastSpecState?.hasSpec && rect.columns >= 88
  const [chatArea, genuiArea] = hasGenUiPanel
    ? split(rect, "columns", [-1, Math.max(36, Math.floor(rect.columns * 0.42))], 1)
    : [rect, undefined]
  if (!chatArea) return

  const chatInner = drawBox(frame.cells, chatArea, {
    border: "rounded",
    title: tel.apiReady ? ` Chat · ${tel.loadedModelId} ` : " Chat ",
    style: frame.styles.style(frame.theme.border),
    titleStyle: frame.styles.style({ ...frame.theme.primary, bold: true }),
  })

  const [statusRow, transcriptRect, ruleRect, inputRect] = split(chatInner, "rows", [1, -1, 1, 3])
  if (statusRow) {
    let x = statusRow.x + 1
    if (handlers.onToggleVisualCards) {
      renderSemanticButton(
        frame,
        { x, y: statusRow.y, columns: 12, rows: 1 },
        {
          id: "chat-visual-cards-toggle",
          label: "Visual Cards",
          compact: true,
          onPress: handlers.onToggleVisualCards,
        },
      )
      x += 13
    }
    const modeLabel = `${cfg.genUiEnabled ? "ON" : "OFF"} (Ctrl+G) · ${st.lastStats}`
    text(frame, x, statusRow.y, truncate(modeLabel, Math.max(1, statusRow.x + statusRow.columns - x - 1)), frame.theme.muted)
  }

  if (transcriptRect) {
    if (st.messages.length === 0) {
      /* the empty-state flame — the consultation's emotional-design note made concrete:
       * a chat nobody has spoken into yet is not a blank rectangle, it is a hearth
       * waiting to be lit. art lives in theme.ts, ember here because warmth, not
       * because anything is active — aegis stays reserved for cryptographic surface. */
      const flameX = transcriptRect.x + Math.max(2, Math.floor(transcriptRect.columns / 2) - 12)
      const flameY = transcriptRect.y + 1
      const flameRows = transcriptRect.rows - 4
      if (flameRows >= emptyFlame.length + 2) {
        emptyFlame.forEach((line, i) => {
          text(frame, flameX, flameY + i, line, { fg: tokens.ember })
        })
        text(
          frame,
          flameX - 8,
          flameY + emptyFlame.length + 1,
          "the hearth is lit — say something",
          frame.theme.muted,
        )
      } else {
        text(
          frame,
          transcriptRect.x + 2,
          transcriptRect.y + 1,
          "Type a message below and press Enter to talk with your model.",
          frame.theme.muted,
        )
      }
    } else {
      const lines: Line[] = []
      const wrapW = Math.max(12, transcriptRect.columns - 3)
      for (const msg of st.messages) {
        const header = msg.role === "user" ? "**You**" : `**Empyrean**${msg.meta ? ` _(${msg.meta})_` : ""}`
        lines.push(...md.lines(header, wrapW))
        if (msg.content.trim()) {
          lines.push(...md.lines(msg.content, wrapW))
        } else if (st.streaming && msg === st.messages[st.messages.length - 1]) {
          lines.push(...md.lines("_thinking..._", wrapW))
        }
        lines.push([])
      }
      ScrollArea.Root(
        frame,
        { id: "chat-scroll", label: "Transcript", total: lines.length, stickToEnd: true },
        (area) =>
          ScrollArea.Viewport(
            area,
            { ...transcriptRect, x: transcriptRect.x + 1, columns: Math.max(1, transcriptRect.columns - 2) },
            (vp) => drawLines(frame, vp.rect, lines, vp.api.offset()),
          ),
      )
    }
  }

  if (ruleRect) {
    text(frame, ruleRect.x + 1, ruleRect.y, "─".repeat(Math.max(1, ruleRect.columns - 2)), frame.theme.muted)
  }

  if (inputRect) {
    text(frame, inputRect.x + 1, inputRect.y, st.streaming ? "⏳" : "❯", frame.theme.primary)
    Textarea.Root(
      frame,
      {
        id: "chat-input",
        label: "Message",
        value: st.draft,
        autoFocus: true,
        placeholder: st.streaming ? "Replying... (Ctrl+X cancels)" : "Ask anything · Enter sends · Esc goes Home",
        onValueChange: (val) => (st.draft = val),
        onSubmit: (val) => {
          if (!val.trim()) return
          st.draft = ""
          sendChatMessage(st, tel, cfg, val, onRedraw)
        },
      },
      (root) =>
        Textarea.Field(root, {
          x: inputRect.x + 3,
          y: inputRect.y,
          columns: Math.max(8, inputRect.columns - 4),
          rows: inputRect.rows,
        }),
    )
  }

  if (genuiArea && st.lastSpecState?.hasSpec) {
    const gInner = drawBox(frame.cells, genuiArea, {
      border: "rounded",
      title: ` Live UI Card (${st.lastSpecState.patchCount} updates) `,
      style: frame.styles.style(frame.theme.info),
      titleStyle: frame.styles.style({ ...frame.theme.info, bold: true }),
    })
    const store = createStateStore(st.lastSpecState.spec.state ?? {})
    const res = renderGenUiSpec({
      spec: st.lastSpecState.spec,
      store,
      frame,
      rect: { x: gInner.x + 1, y: gInner.y, columns: Math.max(4, gInner.columns - 2), rows: gInner.rows },
      focusedButtonIndex: st.actionFocusIdx,
      idPrefix: "chat-live-card",
      onAction: handlers.onAction,
    })
    st.lastRenderedActions = res.actions
  } else {
    st.lastRenderedActions = []
  }
}
