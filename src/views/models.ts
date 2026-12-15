import { createStateStore, type Spec } from "@json-render/core"
import { Dialog, drawBox, type Frame, Input, type Key, Listbox, type Rect, split, text, truncate } from "tui"
import { type BindMode, type RadTuiUserConfig } from "../config.ts"
import { renderGenUiSpec, renderJsonRenderTuiSpec } from "../genui/renderer.ts"
import {
  assessKvCapacity,
  buildEndpointInfo,
  type FleetModelInfo,
  type PresetItem,
  type TelemetrySnapshot,
} from "../system.ts"

export interface ModelsState {
  presets: PresetItem[]
  selectedId: string
  showExtraRad: boolean
  advancedOpen: boolean
  busyMessage: string
  returnToNetworkAfterStart: boolean
  filterQuery: string
  filterActive: boolean
}

export function matchFleetEntry(p: PresetItem, tel: TelemetrySnapshot): FleetModelInfo | undefined {
  if (!tel.fleet || p.id === "fleet") return undefined
  const aliases = p.fleetAliases ?? []
  return tel.fleet.models.find(
    (m) =>
      (p.fleetId && m.id === p.fleetId) ||
      m.id === p.modelId ||
      m.aliases.includes(p.id) ||
      aliases.some((a) => m.id === a || m.aliases.includes(a)),
  )
}

export function getVisiblePresets(st: ModelsState): PresetItem[] {
  const base = st.presets
  const q = st.filterQuery.trim().toLowerCase()
  if (!q) return base
  return base.filter((p) => {
    const hay = [
      p.id,
      p.friendlyName,
      p.modelId,
      p.badge,
      p.driveLabel ?? "",
      ...(p.fleetAliases ?? []),
    ]
      .join(" ")
      .toLowerCase()
    return hay.includes(q)
  })
}

function describeBindMode(mode: BindMode, tel: TelemetrySnapshot, port: number): string {
  if (mode === "lan") {
    return `Home LAN (http://${tel.lanIp}:${port}/v1)`
  }
  if (mode === "tailnet") {
    return tel.tailscaleIp ? `Tailscale (http://${tel.tailscaleIp}:${port}/v1)` : "Tailscale (waiting for IP)"
  }
  return `This computer only (127.0.0.1:${port})`
}

function baseShortName(p: PresetItem): string {
  if (p.id === "qwen38") return "Qwen 3.8 27B (★ Best)"
  if (p.id === "gemma4") return "Gemma 4 E4B (⚡ Fast)"
  if (p.id === "qwen4-df2") return "Qwen 4 35B · DFlash2"
  if (p.id === "qwen4") return "Qwen 4 35B · MTP"
  return `· ${p.friendlyName}`
}

export interface AdvancedDialogActions {
  onCycleBind: () => void
  onCycleCtx: () => void
  onCycleKv: () => void
  onAutotune: () => void
  onRescan: () => void
  onUnload: () => void
  onStop: () => void
}

export function renderModelsView(
  frame: Frame,
  rect: Rect,
  st: ModelsState,
  tel: TelemetrySnapshot,
  cfg: RadTuiUserConfig,
  onHighlight: (id: string) => void,
  onTrigger: (id: string) => void,
  advancedActions?: AdvancedDialogActions,
): void {
  const leftW = Math.max(34, Math.min(42, Math.floor(rect.columns * 0.40)))
  const [leftRect, rightRect] = split(rect, "columns", [leftW, -1], 2)
  if (!leftRect || !rightRect) return

  const visible = getVisiblePresets(st)

  const shortListLabel = (p: PresetItem): string => {
    if (!tel.fleet) {
      return baseShortName(p)
    }
    const fm = matchFleetEntry(p, tel)
    const rawName =
      p.id === "qwen38"
        ? "Qwen 3.8 27B"
        : p.id === "gemma4"
          ? "Gemma 4 E4B"
          : p.id === "qwen4-df2"
            ? "Qwen 4 · DFlash2"
            : p.id === "qwen4"
              ? "Qwen 4 · MTP"
              : p.friendlyName
    if (!fm) return `+ ${rawName} [TUNE+ADD]`
    const state = fm.state.toLowerCase()
    if (state === "resident" || state === "open") return `● ${rawName} [LIVE]`
    if (state === "loading") return `◐ ${rawName} [LOADING]`
    return `○ ${rawName} [STANDBY]`
  }

  const listItems = visible.map((p) => ({
    value: p.id,
    label: shortListLabel(p),
  }))

  if (!listItems.some((i) => i.value === st.selectedId)) {
    st.selectedId = listItems[0]?.value ?? ""
  }

  const showFilterBar = st.filterActive || Boolean(st.filterQuery.trim())
  const [filterRect, listRect] = split(leftRect, "rows", showFilterBar ? [2, -1] : [0, -1], showFilterBar ? 1 : 0)

  if (showFilterBar && filterRect) {
    if (st.filterActive) {
      text(frame, filterRect.x + 1, filterRect.y, "Filter:", frame.theme.primary)
      Input.Root(
        frame,
        {
          id: "model-filter-input",
          label: "Filter Models",
          value: st.filterQuery,
          placeholder: "name, alias, or drive...",
          onValueChange: (val) => (st.filterQuery = val),
          onSubmit: () => {
            st.filterActive = false
          },
        },
        (root) =>
          Input.Field(root, { x: filterRect.x + 9, y: filterRect.y, columns: Math.max(8, filterRect.columns - 10), rows: 1 }),
      )
    } else {
      text(
        frame,
        filterRect.x + 1,
        filterRect.y,
        truncate(`Filter: "${st.filterQuery}" (${listItems.length} match · [/] edit · [r] rescan)`, filterRect.columns - 2),
        frame.theme.info,
      )
    }
  }

  if (listRect) {
    const titlePrefix = st.returnToNetworkAfterStart
      ? " Step 2 of 2: Pick a Model "
      : ` Models (${visible.length} found) `
    const listInner = drawBox(frame.cells, listRect, {
      border: "rounded",
      title: titlePrefix,
      style: frame.styles.style(frame.theme.border),
      titleStyle: frame.styles.style({ ...frame.theme.primary, bold: true }),
    })

    if (listItems.length === 0) {
      text(frame, listInner.x + 1, listInner.y, "No models matched. Press [/] or [r] rescan.", frame.theme.warning)
    } else {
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
            onHighlight(val)
          },
          onValueChange: (val) => {
            onTrigger(val)
          },
        },
        (root) => Listbox.Content(root, { ...listInner, x: listInner.x + 1, columns: Math.max(1, listInner.columns - 2) }),
      )
    }
  }

  const preset = visible.find((p) => p.id === st.selectedId) ?? visible[0]
  const usedGB = tel.vramUsedBytes / 1024 ** 3
  const totalGB = tel.vramTotalBytes / 1024 ** 3
  const fleetEntry = preset ? matchFleetEntry(preset, tel) : undefined
  const fleetState = fleetEntry?.state.toLowerCase() ?? ""
  const isFleetResident = fleetState === "resident" || fleetState === "open"
  const isFleetLoading = fleetState === "loading"

  const isThisRunning = Boolean(preset) && (
    tel.fleet
      ? isFleetResident
      : tel.serverRunning &&
        (tel.serverTarget === preset!.id || tel.loadedModelId === preset!.modelId || tel.serverTarget === preset!.radPath)
  )

  const kvCap = tel.apiReady && tel.liveStats ? assessKvCapacity(tel.liveStats, tel.loadedMaxCtx) : null
  const kvStarved = kvCap?.severity === "starved"
  const kvTight = kvCap?.severity === "tight"

  const actionHint = st.busyMessage
    ? st.busyMessage
    : kvStarved
      ? `⚠ ${kvCap!.message}`
      : tel.fleet
        ? !preset
          ? "Press [r] to rescan local PC & SSD drives for .rad containers."
          : !fleetEntry
            ? `Found on disk (${preset.driveLabel || "local"}) — Enter = Auto-Tune & Load into VRAM.`
            : isFleetResident
              ? `● LIVE now · Enter = Open Chat · [u] = Unload VRAM to standby · [x] = Stop server`
              : isFleetLoading
                ? `◐ Loading into VRAM (${fleetEntry.loadPhase || "preparing"})...`
                : `○ Standby · Enter = Load & Hot-Swap · [t] = Auto-Tune`
        : isThisRunning
          ? `● LIVE now · Enter = Stop & free GPU memory · [x] = Stop server`
          : tel.serverRunning
            ? `Another model is running · Enter = Switch to ${preset?.friendlyName ?? "this model"}`
            : `Ready · Enter = Start ${preset?.friendlyName ?? "this model"} on ${describeBindMode(cfg.bindMode, tel, cfg.port)} (auto-switch enabled)`

  const [telStripRect, detailRect] =
    rightRect.rows >= 22 ? split(rightRect, "rows", [6, -1], 0) : [null, rightRect]

  const summaryChildren = telStripRect ? ["hero-card", "info-kv"] : ["hero-card", "gpu-meter", "info-kv"]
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
          title: preset ? `${preset.friendlyName} · ${fleetEntry ? fleetEntry.state.toUpperCase() : preset.badge}` : "Model Details",
          tone: isThisRunning ? "success" : isFleetLoading ? "warning" : "primary",
        },
        children: summaryChildren,
      },
      "hero-card": {
        type: "MetricCard",
        props: {
          label: preset?.tagline ?? "",
          value: preset?.benchDecode
            ? `Tested Speed: ${preset.benchDecode}`
            : preset?.sizeGiB
              ? `Container: ${preset.sizeGiB.toFixed(1)} GB (${preset.driveLabel || "local"})`
              : "Ready to run",
          subtitle: preset?.benchColdTtft
            ? `First reply (~29K prompt): ${preset.benchColdTtft}`
            : fleetEntry && fleetEntry.aliases.length > 0
              ? `Aliases: ${fleetEntry.aliases.join(", ")}`
              : undefined,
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
                ...(kvCap && kvCap.severity !== "unknown"
                  ? [
                      {
                        key: "KV Capacity",
                        value:
                          kvCap.severity === "ok"
                            ? `✓ ${kvCap.message}`
                            : `⚠ ${kvCap.message}`,
                      },
                    ]
                  : []),
                {
                  key: "Hermes Quality",
                  value: preset.benchScore ? `${preset.benchScore} agentic tasks passed` : preset.inFleet ? "Auto-switch ready" : "Auto-discovered on disk",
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
          title: kvStarved ? "KV Cache Starved" : isThisRunning ? "Live Now" : tel.fleet ? "Instant Switch" : "How to Start",
          message: actionHint,
          severity: kvStarved ? "error" : kvTight ? "warning" : st.busyMessage ? "warning" : isThisRunning ? "success" : "info",
        },
      },
    },
  }

  if (telStripRect) {
    const tInner = drawBox(frame.cells, telStripRect, {
      border: "rounded",
      title: " Live GPU Telemetry (@json-render/tui) ",
      style: frame.styles.style(frame.theme.border),
      titleStyle: frame.styles.style(frame.theme.info),
    })
    const busyStr = tel.gpuBusyPercent !== undefined && tel.gpuBusyPercent !== null ? `${tel.gpuBusyPercent}%` : "--"
    const tempStr = tel.gpuTempC !== undefined && tel.gpuTempC !== null ? `${tel.gpuTempC.toFixed(0)}C` : "--"
    const pwrStr = tel.gpuPowerWatts !== undefined && tel.gpuPowerWatts !== null ? `${tel.gpuPowerWatts.toFixed(0)}W` : "--"
    const decodeNow = tel.liveStats?.decodeTps ? `${tel.liveStats.decodeTps.toFixed(1)} tok/s` : "idle"
    const hasDecodeTrend = Boolean(tel.decodeTpsHistory?.some((v) => v > 0))
    const sparkValues = hasDecodeTrend
      ? tel.decodeTpsHistory!
      : tel.vramGiBHistory && tel.vramGiBHistory.length > 0
        ? tel.vramGiBHistory
        : [Number(usedGB.toFixed(2)), Number(usedGB.toFixed(2))]

    const telemetrySpec: Spec = {
      root: "gpu-strip",
      elements: {
        "gpu-strip": {
          type: "Stack",
          props: { direction: "vertical", gap: 0 },
          children: ["gpu-line", "gpu-bar", "gpu-trend"],
        },
        "gpu-line": {
          type: "Text",
          props: {
            content: `VRAM ${usedGB.toFixed(1)}/${totalGB.toFixed(1)}GB · ${busyStr} ${tempStr} ${pwrStr} · Speed ${decodeNow}`,
            tone: tel.vramRatio > 0.9 ? "destructive" : "primary",
          },
        },
        "gpu-bar": {
          type: "Meter",
          props: {
            value: Number.isFinite(tel.vramRatio) ? tel.vramRatio : 0,
            label: "VRAM",
            tone: tel.vramRatio > 0.9 ? "destructive" : "primary",
          },
        },
        "gpu-trend": {
          type: "Sparkline",
          props: {
            values: sparkValues,
            label: hasDecodeTrend ? "Decode tok/s" : "VRAM GB",
            tone: hasDecodeTrend ? "success" : "selected",
          },
        },
      },
    }
    renderJsonRenderTuiSpec(frame, { ...tInner, x: tInner.x + 1, columns: Math.max(8, tInner.columns - 2) }, telemetrySpec)
  }

  renderGenUiSpec({ spec: detailSpec, store: createStateStore({}), frame, rect: detailRect ?? rightRect })

  if (st.advancedOpen) {
    Dialog.Root(
      frame,
      {
        id: "advanced-settings",
        title: " Advanced Launch Options ",
        open: st.advancedOpen,
        dismissible: true,
        onOpenChange: (open) => (st.advancedOpen = open),
        keys: (key: Key) => {
          const ch = key.name === "char" && key.alone ? key.text : ""
          if (key.name === "escape" || ch === "a") {
            st.advancedOpen = false
            return true
          }
          if (ch === "b") { advancedActions?.onCycleBind(); return true }
          if (ch === "c") { advancedActions?.onCycleCtx(); return true }
          if (ch === "k") { advancedActions?.onCycleKv(); return true }
          if (ch === "t") { st.advancedOpen = false; advancedActions?.onAutotune(); return true }
          if (ch === "r") { st.advancedOpen = false; advancedActions?.onRescan(); return true }
          if (ch === "u") { st.advancedOpen = false; advancedActions?.onUnload(); return true }
          if (ch === "x") { st.advancedOpen = false; advancedActions?.onStop(); return true }
          return false
        },
      },
      (d) =>
        Dialog.Content(
          d,
          {
            x: Math.max(4, Math.floor((frame.rect.columns - 62) / 2)),
            y: Math.max(3, Math.floor((frame.rect.rows - 14) / 2)),
            columns: Math.min(62, frame.rect.columns - 8),
            rows: Math.min(14, frame.rect.rows - 6),
          },
          (part) => {
            const r = part.rect
            const lines = [
              `[b] Network Access : ${describeBindMode(cfg.bindMode, tel, cfg.port)}`,
              `[c] Context Limit  : ${cfg.ctxOverride ? `${cfg.ctxOverride} tokens` : "Preset default"}`,
              `[k] KV Cache Mode  : ${cfg.kvOverride || "Preset default"}`,
              `[t] Auto-Tune Model: Run native rad-autotune & register for switching`,
              `[r] Rescan Drives  : Scan PC & SSDs for new .rad containers`,
              `[u] Unload VRAM    : Unload active model to 0 GB standby`,
              `[x] Stop Server    : Cleanly shut down running server`,
              "",
              `API Host Now: ${buildEndpointInfo(cfg, tel).openAiBaseUrl}`,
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
