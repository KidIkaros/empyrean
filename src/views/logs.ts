import { createStateStore, type Spec } from "@json-render/core"
import { drawBox, type Frame, type Rect, ScrollArea, split, text, truncate } from "tui"
import { renderGenUiSpec } from "../genui/renderer.ts"
import { type BenchContender, readLogTail, type TelemetrySnapshot } from "../system.ts"

export type LogFilterMode = "all" | "errors" | "requests"

export interface LogsBenchState {
  scorecard: BenchContender[]
  logLines: string[]
  lastLogRefresh: number
  logFilter: LogFilterMode
}

const FRIENDLY_CONTENDER_NAMES: Record<string, string> = {
  "radiance-qwen38-tuned": "Qwen 3.8 27B (Tuned ★)",
  "radiance-qwen4-iq6r-df2": "Qwen 4 35B MoE (DFlash2)",
  "radiance-qwen4-iq6r": "Qwen 4 35B MoE (MTP)",
  "radiance-qwen38": "Qwen 3.8 27B (Baseline)",
  "radiance-gemma4": "Gemma 4 E4B (Lightweight)",
  "vulkan-gemma4": "Gemma 4 E4B (Vulkan)",
  "rdnaboosts-qwen36-mtp": "Qwen 3.6 35B (rdna-boosts)",
}

export function refreshLogsState(st: LogsBenchState): void {
  st.logLines = readLogTail(160)
  st.lastLogRefresh = Date.now()
}

export function filterLogLines(lines: string[], mode: LogFilterMode): string[] {
  if (mode === "errors") {
    return lines.filter(
      (l) => l.startsWith("E ") || l.startsWith("W ") || l.includes("refused") || l.includes("400 "),
    )
  }
  if (mode === "requests") {
    return lines.filter((l) => l.startsWith("I req "))
  }
  return lines
}

export function renderLogsBenchView(
  frame: Frame,
  rect: Rect,
  st: LogsBenchState,
  tel?: TelemetrySnapshot,
): void {
  const hasLiveQueue = Boolean(tel?.apiReady && tel.liveStats)
  const scoreH = Math.max(9, Math.min(12, Math.floor(rect.rows * 0.38)))
  const [scoreRect, queueRect, logRect] = split(
    rect,
    "rows",
    hasLiveQueue ? [scoreH, 4, -1] : [scoreH, 0, -1],
    1,
  )
  if (!scoreRect || !logRect) return

  const rows = st.scorecard.map((c) => [
    FRIENDLY_CONTENDER_NAMES[c.label] ?? c.label,
    c.score,
    c.loadS,
    c.coldTtft,
    c.decodeRange,
  ])

  const spec: Spec = {
    root: "score-panel",
    elements: {
      "score-panel": {
        type: "Panel",
        props: {
          title: "RX 9060 XT Speed Scorecard (64K Context, Hermes OMH Tasks)",
          tone: "primary",
        },
        children: rows.length > 0 ? ["score-table"] : ["score-empty"],
      },
      "score-table": {
        type: "TableView",
        props: {
          columns: ["Model", "Hermes", "Load Time", "29K Prompt", "Speed"],
          rows: rows.slice(0, 7),
        },
      },
      "score-empty": {
        type: "AlertBanner",
        props: {
          title: "Scorecard",
          message: "No benchmark summary found yet.",
          severity: "info",
        },
      },
    },
  }
  renderGenUiSpec({ spec, store: createStateStore({}), frame, rect: scoreRect })

  if (hasLiveQueue && queueRect && tel?.liveStats) {
    const s = tel.liveStats
    const hasAlert = Boolean(s.stallAlert)
    const qInner = drawBox(frame.cells, queueRect, {
      border: "rounded",
      title: hasAlert ? " ⚠ Live Queue & Stall Alert " : " Live Queue & Cache Health ",
      style: frame.styles.style(hasAlert ? frame.theme.warning : frame.theme.success),
      titleStyle: frame.styles.style({ ...(hasAlert ? frame.theme.warning : frame.theme.success), bold: true }),
    })
    const summaryLine = `KV ${(s.kvUtil * 100).toFixed(0)}% (${s.kvTokensUsed}/${s.kvTokensTotal}) · Prefix ${(s.prefixHitRate * 100).toFixed(0)}% · Ckpt Evict ${s.ckptEvictionsStoreFull} · Decode ${s.decodeTps.toFixed(1)} tok/s · Draft ${(s.draftAccept * 100).toFixed(0)}%`
    text(frame, qInner.x + 1, qInner.y, truncate(summaryLine, qInner.columns - 2), frame.theme.info)
    if (qInner.rows >= 2) {
      const reqSummary =
        s.stallAlert ||
        (s.requests.length > 0
          ? s.requests
              .slice(0, 2)
              .map((r) => `#${r.id} ${r.state} ${r.prompt}->${r.output}tok ${r.tps.toFixed(1)}t/s ${Math.round(r.ageS)}s`)
              .join("  |  ")
          : `Idle (${s.totalRequests} completed requests)`)
      text(
        frame,
        qInner.x + 1,
        qInner.y + 1,
        truncate(reqSummary, qInner.columns - 2),
        hasAlert ? frame.theme.warning : frame.theme.muted,
      )
    }
  }

  const visibleLines = filterLogLines(st.logLines, st.logFilter)
  const filterTag = st.logFilter === "all" ? "All" : st.logFilter === "errors" ? "Errors & 400s" : "Requests"
  const inner = drawBox(frame.cells, logRect, {
    border: "rounded",
    title: ` Background Server Log [Filter: ${filterTag}] ([f] Filter · [r] Refresh) `,
    style: frame.styles.style(frame.theme.border),
    titleStyle: frame.styles.style(frame.theme.info),
  })
  ScrollArea.Root(
    frame,
    { id: "server-logs", label: "Server Logs", total: visibleLines.length, stickToEnd: true },
    (area) =>
      ScrollArea.Viewport(area, { ...inner, x: inner.x + 1, columns: Math.max(1, inner.columns - 2) }, (vp) => {
        const offset = vp.api.offset()
        for (let r = 0; r < vp.rect.rows; r++) {
          const line = visibleLines[offset + r]
          if (line === undefined) break
          const style = line.startsWith("E ") || line.includes("400 ")
            ? frame.theme.destructive
            : line.startsWith("W ") || line.includes("refused")
              ? frame.theme.warning
              : line.startsWith("I req ")
                ? frame.theme.info
                : undefined
          text(frame, vp.rect.x, vp.rect.y + r, truncate(line, vp.rect.columns), style)
        }
      }),
  )
}
