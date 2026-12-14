import { createStateStore, type Spec } from "@json-render/core"
import { Dialog, drawBox, type Frame, Listbox, type Rect, split, text, truncate } from "tui"
import { type BindMode, type RadTuiUserConfig } from "../config.ts"
import { renderGenUiSpec } from "../genui/renderer.ts"
import { type PresetItem, resolveBindHost, type TelemetrySnapshot } from "../system.ts"

export interface ModelsState {
  presets: PresetItem[]
  selectedId: string
  showExtraRad: boolean
  advancedOpen: boolean
  busyMessage: string
  returnToNetworkAfterStart: boolean
}

const EXPAND_EXTRA_VALUE = "__toggle_extra_rad__"

export function getVisiblePresets(st: ModelsState): PresetItem[] {
  const tuned = st.presets.filter((p) => p.sourceType === "preset")
  const extra = st.presets.filter((p) => p.sourceType === "rad")
  if (st.showExtraRad || tuned.length === 0) {
    return [...tuned, ...extra]
  }
  return tuned
}

function describeBindMode(mode: BindMode, tel: TelemetrySnapshot, port: number): string {
  if (mode === "tailnet") {
    return tel.tailscaleIp ? `Tailscale only (${tel.tailscaleIp}:${port})` : `Tailscale (waiting for IP)`
  }
  if (mode === "lan") {
    return `Home network (${tel.lanIp}:${port})`
  }
  return `This computer only (127.0.0.1:${port})`
}

export function renderModelsView(
  frame: Frame,
  rect: Rect,
  st: ModelsState,
  tel: TelemetrySnapshot,
  cfg: RadTuiUserConfig,
  onHighlight: (id: string) => void,
  onTrigger: (id: string) => void,
): void {
  const leftW = Math.max(30, Math.min(38, Math.floor(rect.columns * 0.36)))
  const [leftRect, rightRect] = split(rect, "columns", [leftW, -1], 2)
  if (!leftRect || !rightRect) return

  const tuned = st.presets.filter((p) => p.sourceType === "preset")
  const extra = st.presets.filter((p) => p.sourceType === "rad")
  const visible = getVisiblePresets(st)

  const shortListLabel = (p: PresetItem): string => {
    if (p.id === "fleet") return "Fleet Mode (★ Paid-API)"
    if (p.id === "qwen38") return "Qwen 3.8 27B (★ Best)"
    if (p.id === "gemma4") return "Gemma 4 E4B (⚡ Fast)"
    if (p.id === "qwen4-df2") return "Qwen 4 35B · DFlash2"
    if (p.id === "qwen4") return "Qwen 4 35B · MTP"
    return p.sourceType === "preset" ? `${p.friendlyName}` : `${p.friendlyName} (.rad)`
  }

  const listItems = visible.map((p) => ({
    value: p.id,
    label: shortListLabel(p),
  }))
  if (!st.showExtraRad && extra.length > 0) {
    listItems.push({
      value: EXPAND_EXTRA_VALUE,
      label: `More .rad files (+${extra.length})...`,
    })
  } else if (st.showExtraRad && extra.length > 0 && tuned.length > 0) {
    listItems.push({
      value: EXPAND_EXTRA_VALUE,
      label: "Hide extra .rad files",
    })
  }

  if (!listItems.some((i) => i.value === st.selectedId)) {
    st.selectedId = listItems[0]?.value ?? ""
  }

  const listInner = drawBox(frame.cells, leftRect, {
    border: "rounded",
    title: st.returnToNetworkAfterStart ? " Step 2 of 2: Pick a Model " : " Choose an AI Model ",
    style: frame.styles.style(frame.theme.border),
    titleStyle: frame.styles.style({ ...frame.theme.primary, bold: true }),
  })

  Listbox.Root(
    frame,
    {
      id: "model-picker",
      label: "AI Models",
      items: listItems,
      highlighted: st.selectedId,
      value: st.selectedId,
      activation: "manual",
      onHighlight: (val) => {
        st.selectedId = val
        if (val !== EXPAND_EXTRA_VALUE) onHighlight(val)
      },
      onValueChange: (val) => {
        if (val === EXPAND_EXTRA_VALUE) {
          st.showExtraRad = !st.showExtraRad
          const next = getVisiblePresets(st)
          st.selectedId = next[0]?.id ?? ""
          return
        }
        onTrigger(val)
      },
    },
    (root) => Listbox.Content(root, { ...listInner, x: listInner.x + 1, columns: Math.max(1, listInner.columns - 2) }),
  )

  // Right pane: clean single-panel GenUI summary (zero nested inner boxes inside Panel)
  if (st.selectedId === EXPAND_EXTRA_VALUE) {
    const infoSpec: Spec = {
      root: "extra-panel",
      elements: {
        "extra-panel": {
          type: "Panel",
          props: { title: "Standalone .rad Files", tone: "primary" },
          children: ["extra-msg"],
        },
        "extra-msg": {
          type: "MetricCard",
          props: {
            label: "Press Enter",
            value: st.showExtraRad ? "Hide extra .rad files" : `Show ${extra.length} other .rad file(s) found on disk`,
            subtitle: "These use automatic settings instead of hand-tuned 64K presets.",
            tone: "primary",
          },
        },
      },
    }
    renderGenUiSpec({ spec: infoSpec, store: createStateStore({}), frame, rect: rightRect })
  } else {
    const preset = visible.find((p) => p.id === st.selectedId) ?? visible[0]
    const usedGB = tel.vramUsedBytes / 1024 ** 3
    const totalGB = tel.vramTotalBytes / 1024 ** 3
    const isThisRunning =
      Boolean(preset) &&
      tel.serverRunning &&
      (tel.serverTarget === preset!.id || tel.loadedModelId === preset!.modelId || tel.serverTarget === preset!.radPath)

    const actionHint = st.busyMessage
      ? st.busyMessage
      : isThisRunning
        ? `Running now · Press Enter to stop and free GPU memory`
        : tel.serverRunning
          ? `Another model is running · Press Enter to stop it first, or [x]`
          : `Ready · Press Enter to start ${preset?.friendlyName ?? "this model"} on ${describeBindMode(cfg.bindMode, tel, cfg.port)}`

    const detailSpec: Spec = {
      root: "detail-root",
      elements: {
        "detail-root": {
          type: "Stack",
          props: { direction: "vertical", gap: 1 },
          children: ["summary-panel", "action-banner"],
        },
        "summary-panel": {
          type: "Panel",
          props: {
            title: preset ? `${preset.friendlyName} · ${preset.badge}` : "Model Details",
            tone: isThisRunning ? "success" : "primary",
          },
          children: ["hero-card", "gpu-meter", "info-kv"],
        },
        "hero-card": {
          type: "MetricCard",
          props: {
            label: preset?.tagline ?? "",
            value: preset?.benchDecode ? `Tested Speed: ${preset.benchDecode}` : "Ready to run",
            subtitle: preset?.benchColdTtft ? `First reply (~29K prompt): ${preset.benchColdTtft}` : undefined,
            tone: isThisRunning ? "success" : "primary",
          },
        },
        "gpu-meter": {
          type: "MeterBar",
          props: {
            label: "GPU Memory Now",
            value: usedGB,
            max: totalGB,
            unit: " GB",
            tone: tel.vramRatio > 0.9 ? "warning" : "primary",
          },
        },
        "info-kv": {
          type: "KeyValueList",
          props: {
            items: preset
              ? [
                  { key: "GPU Fit", value: preset.vramNote },
                  {
                    key: "Hermes Quality",
                    value: preset.benchScore ? `${preset.benchScore} agentic tasks passed` : "Not tested in Hermes yet",
                  },
                  {
                    key: "Context Window",
                    value: `${Math.round((cfg.ctxOverride ?? preset.ctx) / 1024)}K tokens`,
                  },
                  {
                    key: "Network Access",
                    value: describeBindMode(cfg.bindMode, tel, cfg.port),
                  },
                ]
              : [],
          },
        },
        "action-banner": {
          type: "AlertBanner",
          props: {
            title: isThisRunning ? "Currently Running" : "How to Start",
            message: actionHint,
            severity: st.busyMessage ? "warning" : isThisRunning ? "success" : "info",
          },
        },
      },
    }
    renderGenUiSpec({ spec: detailSpec, store: createStateStore({}), frame, rect: rightRect })
  }

  if (st.advancedOpen) {
    Dialog.Root(
      frame,
      {
        id: "advanced-settings",
        title: " Advanced Launch Options ",
        open: st.advancedOpen,
        onOpenChange: (open) => (st.advancedOpen = open),
      },
      (d) =>
        Dialog.Content(
          d,
          {
            x: Math.max(4, Math.floor((frame.rect.columns - 62) / 2)),
            y: Math.max(3, Math.floor((frame.rect.rows - 13) / 2)),
            columns: Math.min(62, frame.rect.columns - 8),
            rows: Math.min(13, frame.rect.rows - 6),
          },
          (part) => {
            const r = part.rect
            const lines = [
              `[b] Network Access : ${describeBindMode(cfg.bindMode, tel, cfg.port)}`,
              `[c] Context Limit  : ${cfg.ctxOverride ? `${cfg.ctxOverride} tokens` : "Preset default"}`,
              `[k] KV Cache Mode  : ${cfg.kvOverride || "Preset default"}`,
              `[x] Stop Server    : Cleanly shut down running model`,
              `[X] Force Stop     : Force kill if a server hangs`,
              "",
              `API Host Now: http://${resolveBindHost(cfg.bindMode, tel)}:${cfg.port}/v1`,
              "",
              "Press a or Esc to close.",
            ]
            lines.forEach((line, i) => {
              if (i < r.rows) {
                text(frame, r.x + 1, r.y + i, truncate(line, r.columns - 2), i < 3 ? frame.theme.info : undefined)
              }
            })
          },
        ),
    )
  }
}
