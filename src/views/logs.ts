import { createStateStore, type Spec } from "@json-render/core"
import { drawBox, drawMeter, drawSparkline, type Frame, type Rect, ScrollArea, split, Table, text, truncate } from "tui"
import { renderGenUiSpec } from "../genui/renderer.ts"
import { assessKvCapacity, type BenchContender, readLogTail, type TelemetrySnapshot } from "../system.ts"
import { renderSemanticButtonRow } from "../ui.ts"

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
  ui?: { onAction?: (id: string) => boolean },
): void {
  const showTelBar = rect.rows >= 22
  const hasLiveQueue = Boolean(tel?.apiReady && tel.liveStats)
  const scoreH = Math.max(8, Math.min(11, Math.floor(rect.rows * 0.34)))
  const paneSpecs: Array<{ key: "tel" | "score" | "queue" | "log"; size: number }> = []
  if (showTelBar) paneSpecs.push({ key: "tel", size: 4 })
  paneSpecs.push({ key: "score", size: scoreH })
  if (hasLiveQueue) paneSpecs.push({ key: "queue", size: 4 })
  paneSpecs.push({ key: "log", size: -1 })
  const rects = split(rect, "rows", paneSpecs.map((p) => p.size), 1)
  const telRect = paneSpecs.findIndex((p) => p.key === "tel") >= 0 ? rects[paneSpecs.findIndex((p) => p.key === "tel")] : undefined
  const scoreRect = rects[paneSpecs.findIndex((p) => p.key === "score")]
  const queueRect = paneSpecs.findIndex((p) => p.key === "queue") >= 0 ? rects[paneSpecs.findIndex((p) => p.key === "queue")] : undefined
  const logRect = rects[paneSpecs.findIndex((p) => p.key === "log")]
  if (!scoreRect || !logRect) return

  if (showTelBar && telRect) {
    const tInner = drawBox(frame.cells, telRect, {
      border: "rounded",
      title: " Live GPU & Decode History ",
      style: frame.styles.style(frame.theme.info),
      titleStyle: frame.styles.style({ ...frame.theme.info, bold: true }),
    })
    const usedGB = (tel?.vramUsedBytes ?? 0) / 1024 ** 3
    const totalGB = (tel?.vramTotalBytes ?? 17095983104) / 1024 ** 3
    const busy = tel?.gpuBusyPercent !== undefined && tel.gpuBusyPercent !== null ? `${tel.gpuBusyPercent}%` : "--"
    const temp = tel?.gpuTempC !== undefined && tel.gpuTempC !== null ? `${tel.gpuTempC.toFixed(0)}C` : "--"
    const pwr = tel?.gpuPowerWatts !== undefined && tel.gpuPowerWatts !== null ? `${tel.gpuPowerWatts.toFixed(0)}W` : "--"
    const labelStr = `VRAM ${usedGB.toFixed(2)}/${totalGB.toFixed(1)} GB · GPU ${busy} · ${temp} · ${pwr}`
    const [leftMetric, rightSpark] = split(
      { ...tInner, x: tInner.x + 1, columns: Math.max(10, tInner.columns - 2) },
      "columns",
      [-1, Math.max(18, Math.floor(tInner.columns * 0.35))],
      2,
    )
    if (leftMetric) {
      text(frame, leftMetric.x, leftMetric.y, truncate(labelStr, leftMetric.columns), frame.theme.selected)
      if (leftMetric.rows >= 2) {
        drawMeter(frame, { x: leftMetric.x, y: leftMetric.y + 1, columns: leftMetric.columns, rows: 1 }, tel?.vramRatio ?? 0, {
          style: (tel?.vramRatio ?? 0) > 0.9 ? frame.theme.destructive : frame.theme.primary,
        })
      }
    }
    if (rightSpark && rightSpark.columns >= 6) {
      const hist = tel?.decodeTpsHistory?.some((v) => v > 0)
        ? tel.decodeTpsHistory!
        : tel?.vramGiBHistory?.length
          ? tel.vramGiBHistory
          : [Number(usedGB.toFixed(2))]
      text(
        frame,
        rightSpark.x,
        rightSpark.y,
        truncate(tel?.decodeTpsHistory?.some((v) => v > 0) ? "Decode tok/s trend" : "VRAM GB trend", rightSpark.columns),
        frame.theme.muted,
      )
      if (rightSpark.rows >= 2) {
        drawSparkline(frame, { x: rightSpark.x, y: rightSpark.y + 1, columns: rightSpark.columns, rows: 1 }, hist, {
          style: tel?.decodeTpsHistory?.some((v) => v > 0) ? frame.theme.success : frame.theme.info,
        })
      }
    }
  }

  const rows = st.scorecard.map((c, idx) => ({
    value: c.label || `row-${idx}`,
    cells: [
      FRIENDLY_CONTENDER_NAMES[c.label] ?? c.label,
      c.score,
      c.loadS,
      c.coldTtft,
      c.decodeRange,
    ],
  }))

  const sInner = drawBox(frame.cells, scoreRect, {
    border: "rounded",
    title: " RX 9060 XT Speed Scorecard (64K Context, Hermes OMH Tasks) ",
    style: frame.styles.style(frame.theme.border),
    titleStyle: frame.styles.style({ ...frame.theme.primary, bold: true }),
  })
  if (rows.length > 0) {
    const tw = Math.max(20, sInner.columns - 2)
    Table.Root(
      frame,
      {
        id: "scorecard-table",
        label: "RX 9060 XT Speed Scorecard",
        focusable: false,
        columns: [
          { label: "Model", width: Math.max(18, Math.floor(tw * 0.34)), align: "left" },
          { label: "Hermes", width: 8, align: "right" },
          { label: "Load", width: 8, align: "right" },
          { label: "29K Prompt", width: 12, align: "right" },
          { label: "Speed", align: "right" },
        ],
        rows: rows.slice(0, 7),
      },
      (root) => Table.Content(root, { ...sInner, x: sInner.x + 1, columns: tw }),
    )
  } else {
    renderGenUiSpec({
      spec: {
        root: "score-empty",
        elements: {
          "score-empty": {
            type: "AlertBanner",
            props: { title: "Scorecard", message: "No benchmark summary found yet.", severity: "info" },
          },
        },
      },
      store: createStateStore({}),
      frame,
      rect: sInner,
    })
  }

  if (hasLiveQueue && queueRect && tel?.liveStats) {
    const s = tel.liveStats
    const cap = assessKvCapacity(s, tel.loadedMaxCtx)
    const capAlert = cap.severity === "starved" || cap.severity === "tight"
    const hasAlert = Boolean(s.stallAlert) || cap.severity === "starved"
    const qInner = drawBox(frame.cells, queueRect, {
      border: "rounded",
      title: hasAlert ? " ⚠ Live Queue & Stall Alert " : " Live Queue & Cache Health ",
      style: frame.styles.style(hasAlert ? frame.theme.warning : frame.theme.success),
      titleStyle: frame.styles.style({ ...(hasAlert ? frame.theme.warning : frame.theme.success), bold: true }),
    })
    const summaryLine = `KV ${(s.kvUtil * 100).toFixed(0)}% (${s.kvTokensUsed}/${s.kvTokensTotal}) · Prefix ${(s.prefixHitRate * 100).toFixed(0)}% · Ckpt Evict ${s.ckptEvictionsStoreFull} · Decode ${s.decodeTps.toFixed(1)} tok/s · Draft ${(s.draftAccept * 100).toFixed(0)}%`
    text(frame, qInner.x + 1, qInner.y, truncate(summaryLine, qInner.columns - 2), frame.theme.info)
    if (qInner.rows >= 2) {
      const capLine =
        cap.severity !== "unknown"
          ? `${cap.severity === "ok" ? "✓" : "⚠"} Capacity: ${cap.message}`
          : ""
      const reqSummary =
        capAlert && capLine
          ? capLine
          : s.stallAlert ||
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
        capAlert || s.stallAlert ? frame.theme.warning : frame.theme.muted,
      )
    }
  }

  const visibleLines = filterLogLines(st.logLines, st.logFilter)
  const filterTag = st.logFilter === "all" ? "All" : st.logFilter === "errors" ? "Errors & 400s" : "Requests"
  const [logControlsRect, logBodyRect] = split(logRect, "rows", [1, -1], 0)
  if (logControlsRect) {
    renderSemanticButtonRow(
      frame,
      { x: logControlsRect.x + 2, y: logControlsRect.y, columns: Math.max(1, logControlsRect.columns - 4), rows: 1 },
      [
        { id: "logs-cycle-filter", label: `f filter:${st.logFilter}`, disabled: !ui?.onAction, onPress: () => ui?.onAction?.("logs-filter") },
        { id: "logs-refresh-now", label: "r refresh", disabled: !ui?.onAction, onPress: () => ui?.onAction?.("logs-refresh") },
      ],
      { compact: true, gap: 2 },
    )
  }
  const inner = drawBox(frame.cells, logBodyRect ?? logRect, {
    border: "rounded",
    title: ` Background Server Log [Filter: ${filterTag}] `,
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
