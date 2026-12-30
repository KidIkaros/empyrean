import { createStateStore, type Spec } from "@json-render/core"
import { Dialog, drawBox, type Frame, Input, type Key, Listbox, type Rect, split, text, truncate } from "tui"
import { type BindMode, type RadTuiUserConfig } from "../config.ts"
import { renderGenUiSpec, renderJsonRenderTuiSpec } from "../genui/renderer.ts"
import {
  assessKvCapacity,
  detectVramLeakSignature,
  buildEndpointInfo,
  containerSupportCached,
  primeContainerSupport,
  type ContainerSupport,
  type FleetModelInfo,
  type PresetItem,
  type TelemetrySnapshot,
  mergeEndpointRows,
} from "../system.ts"
import { renderSemanticButton, shouldActivateListValue } from "../ui.ts"

export interface ModelsState {
  presets: PresetItem[]
  selectedId: string
  liveFocusDone: boolean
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

/* the list label is the preset's own data-driven identity — no id-keyed hardcoding,
 * so a model the fleet.yaml curates (or autotune adds) presents exactly like the rest */
function baseShortName(p: PresetItem): string {
  return p.label
}

function compactDriveLabel(drive: string): string {
  if (drive === "Fast local") return "fast"
  if (drive === "USB SSD") return "USB"
  return drive
}

function describeStorageCopies(p: PresetItem): string | null {
  if (!p.copies || p.copies.length < 2) return null
  const drives = Array.from(new Set(p.copies.map((c) => compactDriveLabel(c.drive))))
  return `${p.copies.length} copies: ${drives.join("+")}${p.copySizeMismatch ? " · sizes differ" : ""}`
}

export interface AdvancedDialogActions {
  onCycleBind: () => void
  onCycleCtx: () => void
  onCycleKv: () => void
  onAutotune: () => void
  onRescan: () => void
  onStop: () => void
  /** forward a key into the app's action registry — the dialog traps keys while open,
   * so without this the cheat-sheet keys it documents would be dead inside it */
  onDialogKey?: (key: Key) => boolean
  /** Invoke the app action registry by stable action id (semantic buttons use this). */
  onAction?: (id: string) => boolean
}

function renderModelsTelemetry(frame: Frame, telStripRect: Rect, tel: TelemetrySnapshot, usedGB: number, totalGB: number): void {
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

function renderAdvancedDialog(
  frame: Frame,
  st: ModelsState,
  tel: TelemetrySnapshot,
  cfg: RadTuiUserConfig,
  advancedActions?: AdvancedDialogActions,
): void {
  Dialog.Root(
    frame,
    {
      id: "advanced-settings",
      title: " Advanced Launch Options ",
      open: st.advancedOpen,
      dismissible: true,
      onOpenChange: (open) => (st.advancedOpen = open),
      keys: (key: Key) => {
        if (key.name === "escape") {
          st.advancedOpen = false
          return true
        }
        /* forward into the app's action registry: the keys this cheat-sheet documents
         * are the same actions, with the same two-step confirm for destructive ones.
         * A parallel key table here would be the split-brain key system all over again. */
        if (advancedActions?.onDialogKey?.(key)) return true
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
          const actionLine = (
            y: number,
            id: string,
            keyLabel: string,
            description: string,
            danger = false,
          ) => {
            if (y >= r.rows) return
            const width = Math.min(keyLabel.length, Math.max(0, r.columns - 2))
            renderSemanticButton(frame, { x: r.x + 1, y: r.y + y, columns: width, rows: 1 }, {
              id: `advanced-${id}`,
              label: keyLabel,
              compact: true,
              disabled: !advancedActions?.onAction,
              style: danger ? frame.theme.destructive : frame.theme.info,
              onPress: () => advancedActions?.onAction?.(id),
            })
            text(
              frame,
              r.x + 1 + width + 1,
              r.y + y,
              truncate(description, Math.max(0, r.columns - width - 4)),
              danger ? frame.theme.warning : undefined,
            )
          }
          actionLine(0, "models-bind", "b network", `: ${describeBindMode(cfg.bindMode, tel, cfg.port)}`)
          actionLine(1, "models-ctx", "c context", `: ${cfg.ctxOverride ? `${cfg.ctxOverride} tokens` : "Preset default"}`)
          actionLine(2, "models-kv", "k kv cache", `: ${cfg.kvOverride || "Preset default"}`)
          actionLine(3, "models-autotune", "t autotune", ": run native rad-autotune & register for switching")
          actionLine(4, "models-rescan", "r rescan", ": scan PC & SSDs for new .rad containers")
          actionLine(6, "models-stop", "x stop", ": press twice to cleanly shut down server", true)
          if (r.rows > 8) {
            text(frame, r.x + 1, r.y + 8, truncate(`API Host Now: ${buildEndpointInfo(cfg, tel).openAiBaseUrl}`, r.columns - 2), frame.theme.muted)
          }
          if (r.rows > 10) {
            renderSemanticButton(frame, { x: r.x + 1, y: r.y + 10, columns: 10, rows: 1 }, {
              id: "advanced-close",
              label: "Close",
              style: frame.theme.info,
              onPress: () => (st.advancedOpen = false),
            })
            text(frame, r.x + 13, r.y + 10, truncate("a/Esc also closes", Math.max(0, r.columns - 15)), frame.theme.muted)
          }
        },
      ),
  )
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

  /* supported/unsupported separation: prime rad-info scans for everything visible
   * (in-flight dedup makes this cheap), read the cache, and sort the entries whose
   * kernels this box cannot serve to the bottom. Unknown scans stay neutral —
   * never guess a model dead before the evidence lands. */
  const effSt: ModelsState = { ...st, presets: mergeEndpointRows(st.presets, tel.apiModels ?? []) }
  const supportOf = new Map<string, ContainerSupport | null>()
  for (const p of getVisiblePresets(effSt)) {
    if (!p.radPath) continue
    supportOf.set(p.id, containerSupportCached(p.radPath))
    if (!supportOf.get(p.id)) primeContainerSupport(p.radPath)
  }
  const visible = getVisiblePresets(effSt).slice().sort((a, b) => {
    /* endpoint rows sit between operable-local and unsupported: visible and usable,
     * but distinct from what this machine itself can serve */
    const ea = a.endpointOnly ? 0.5 : 0
    const eb = b.endpointOnly ? 0.5 : 0
    if (ea !== eb) return ea - eb
    const sa = supportOf.get(a.id)
    const sb = supportOf.get(b.id)
    const da = sa && !sa.supported ? 1 : 0
    const db = sb && !sb.supported ? 1 : 0
    return da - db
  })
  const narrowList = leftRect.columns < 40
  const compressedName = (p: PresetItem) => p.friendlyName.replace(/\s*\(([^)]*\s[^)]*)\)/g, "")
  const compressedCounts = new Map<string, number>()
  if (narrowList) {
    for (const p of visible) {
      const key = compressedName(p).toLowerCase()
      compressedCounts.set(key, (compressedCounts.get(key) ?? 0) + 1)
    }
  }
  const narrowName = (p: PresetItem) => {
    const compressed = compressedName(p)
    return (compressedCounts.get(compressed.toLowerCase()) ?? 0) > 1 ? p.id : compressed
  }

  const endpointStateOf = (p: PresetItem): string => {
    const fm = matchFleetEntry(p, tel)
    if (fm) return fm.state.toLowerCase()
    const api = (tel.apiModels ?? []).find((m) => m.id === p.modelId)
    return (api?.state ?? "").toLowerCase()
  }
  const shortListLabel = (p: PresetItem): string => {
    if (p.endpointOnly) {
      const name = narrowList ? narrowName(p) : baseShortName(p)
      const state = endpointStateOf(p)
      if (state === "resident" || state === "open") return `● ${name} [LIVE·endpoint]`
      if (state === "loading") return `◐ ${name} [LOADING·endpoint]`
      return `○ ${name} [endpoint]`
    }
    if (!tel.fleet) {
      return narrowList ? narrowName(p) : baseShortName(p)
    }
    const fm = matchFleetEntry(p, tel)
    /* narrow rows prefer a unique recognizable name; if compression collapses variants
     * into the same text, the canonical id is the distinguishing name */
    const rawName = narrowList
      ? narrowName(p)
      : p.friendlyName.replace(/\s*\(([^)]*\s[^)]*)\)/g, "")
    if (!fm) return `+ ${rawName} [${p.experimental ? "EXP" : "TUNE+ADD"}]`
    const sup = supportOf.get(p.id)
    if (sup && !sup.supported) return `✕ ${rawName} [UNSUPPORTED]`
    const state = fm.state.toLowerCase()
    const chosen = fm.pinned ? "·CHOSEN" : ""
    if (state === "resident" || state === "open") return `● ${rawName} [LIVE${chosen}]`
    if (state === "loading") return `◐ ${rawName} [LOADING${chosen}]`
    return `○ ${rawName} [STANDBY${chosen}]`
  }

  const listItems = visible.map((p) => ({
    value: p.id,
    label: shortListLabel(p),
  }))

  /* One-shot live-first focus: selectedId initializes to the first preset at creation —
   * before telemetry exists there is nothing better to pick. When fleet telemetry first
   * arrives, re-point the selection ONCE at the resident model: the operator's first
   * question is "what is running?", not "what is alphabetically first?". One-shot on
   * purpose — after this, the cursor is the operator's, and a later load must never yank
   * it. The tradeoff is accepted: a keypress in the first second before telemetry lands
   * can be overridden once; the consequence is trivial and the race window is small. */
  if (!st.liveFocusDone && tel.fleet) {
    st.liveFocusDone = true
    const live = visible.find((p) => {
      const fm = matchFleetEntry(p, tel)
      const s = fm?.state?.toLowerCase() ?? ""
      return s === "resident" || s === "open"
    })
    if (live) st.selectedId = live.id
  }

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
      /* Opening filter mode is an explicit keyboard mode: focus follows it, rather than
       * leaving keystrokes in the listbox while the visible input sits unfocused. */
      frame.focus("model-filter-input")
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
          /* typeahead off: single letters are registry actions (s start, t autotune...), and a row
           * whose name starts with one would otherwise hijack the key. Search is the / filter. */
          typeahead: false,
          items: listItems,
          highlighted: st.selectedId,
          value: st.selectedId,
          activation: "manual",
          onHighlight: (val) => {
            st.selectedId = val
            onHighlight(val)
          },
          onValueChange: (val, details) => {
            if (shouldActivateListValue(st, val, details)) onTrigger(val)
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

  /* a running server whose API does not answer is NOT a server you can operate — the worst
   * version of this failure offered "switch model" actions that silently could not work.
   * name the actual problem before any action hint. */
  /* passive mode never probes the API — absence of apiReady there is by design, not breakage */
  const apiBroken = tel.serverRunning && !tel.apiReady && !st.busyMessage && cfg.telemetryMode !== "passive"
  const apiBrokenHint = tel.authRequired
    ? `⚠ server is running but API key auth fails — fix the key in Settings, then press [r]`
    : `⚠ server process is alive but its API does not answer — check the Logs tab before acting`

  /* the zero-resident vram-retention leak is a real recurring bug on this class of box —
   * surface it before any action hint or the user debugs phantoms (503s on an empty card) */
  const leak = detectVramLeakSignature(tel)

  const selectedSupport = preset ? supportOf.get(preset.id) : null
  const selectedUnsupported = selectedSupport && !selectedSupport.supported

  const actionHint = st.busyMessage
    ? st.busyMessage
    : apiBroken
      ? apiBrokenHint
      : leak
        ? `⚠ server holds ${leak.heldGib} GiB VRAM with zero residents — likely the retention leak; restart the server to reclaim`
        : kvStarved
      ? `⚠ ${kvCap!.message}`
      : selectedUnsupported
        ? `✕ unsupported on this GPU — ${selectedSupport!.reason}`
      : tel.fleet
        ? !preset
          ? "Press [r] to rescan local PC & SSD drives for .rad containers."
          : !fleetEntry
            ? preset.inFleet
              ? `In fleet.yaml but not served — Enter copies: empyrean fleet reload`
              : `Found on disk (${preset.driveLabel || "local"}) — Enter = Auto-Tune & register in the fleet.`
            : isFleetResident
              ? `● LIVE now · Enter = Open Chat · [x] = Stop server`
              : isFleetLoading
                ? `◐ Loading into VRAM (${fleetEntry.loadPhase || "preparing"})...`
                : `○ cold · Enter/click Choose = start it · also: empyrean fleet choose ${fleetEntry.id} · or the Web Dashboard`
        : preset?.inFleet
          ? tel.serverRunning
            ? `⚠ a server runs but the fleet API is not visible — Enter names the conflict`
            : `○ the fleet is down — Enter = start it cold (systemd) · this model is chosen when it answers`
        : isThisRunning
          ? `● LIVE now · Enter = Open Chat · [x] = Stop server (press twice)`
          : tel.serverRunning
            ? `Another model is running · Enter = Switch to ${preset?.friendlyName ?? "this model"}`
            : `Ready · Enter = Start ${preset?.friendlyName ?? "this model"} on ${describeBindMode(cfg.bindMode, tel, cfg.port)} (auto-switch enabled)`

  const [telStripRect, detailRect] =
    rightRect.rows >= 22 ? split(rightRect, "rows", [6, -1], 0) : [null, rightRect]

  const primaryActionLabel = !preset || st.busyMessage || isFleetLoading || apiBroken
    ? ""
    : selectedUnsupported
      ? "Open Convert Kit — reconvert from source"
    : tel.fleet
      ? !fleetEntry
        ? preset.inFleet
          ? "Copy Fleet Reload Command"
          : "Auto-Tune into the Fleet"
        : isFleetResident
          ? "Open Chat"
          : "Choose"
      : preset?.inFleet
        ? tel.serverRunning
          ? "Explain the Conflict"
          : "Start the Fleet (cold)"
      : isThisRunning
        ? "Open Chat"
        : tel.serverRunning
          ? "Switch To This Model"
          : "Start This Model"

  const summaryChildren = telStripRect ? ["hero-card", "info-kv"] : ["hero-card", "gpu-meter", "info-kv"]
  const detailSpec: Spec = {
    root: "detail-root",
    elements: {
      "detail-root": {
        type: "Stack",
        props: { direction: "vertical", gap: 1 },
        children: primaryActionLabel ? ["summary-panel", "action-banner", "model-primary-action"] : ["summary-panel", "action-banner"],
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
                /* the naming law's anchor row: whatever the display name up in the title,
                 * the control-plane identity of this model is always visible beside it —
                 * the same string hermes configs and `empyrean fleet choose` name */
                { key: preset.inFleet ? "Fleet ID" : "Container", value: preset.modelId },
                ...(fleetEntry && !isFleetResident
                  ? [{ key: "Serve Control", value: `empyrean fleet choose ${fleetEntry.id} · or the Web Dashboard` }]
                  : []),
                { key: "GPU Fit", value: preset.vramNote },
                ...(describeStorageCopies(preset)
                  ? [{ key: "Storage Copies", value: describeStorageCopies(preset)! }]
                  : []),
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
      "model-primary-action": {
        type: "ActionButton",
        props: {
          label: primaryActionLabel || "Activate",
          action: selectedUnsupported ? "prefill_convert" : "activate_model",
          params: selectedUnsupported ? { query: "" } : { preset: preset?.id ?? "" },
          tone: isThisRunning ? "secondary" : "primary",
        },
      },
      "action-banner": {
        type: "AlertBanner",
        props: {
          title: kvStarved ? "KV Cache Starved" : isThisRunning ? "Live Now" : tel.fleet ? "Fleet State" : "How to Start",
          message: actionHint,
          severity: kvStarved ? "error" : kvTight ? "warning" : st.busyMessage ? "warning" : isThisRunning ? "success" : "info",
        },
      },
    },
  }

  if (telStripRect) renderModelsTelemetry(frame, telStripRect, tel, usedGB, totalGB)

  renderGenUiSpec({
    spec: detailSpec,
    store: createStateStore({}),
    frame,
    rect: detailRect ?? rightRect,
    idPrefix: "models-detail",
    onAction: preset && primaryActionLabel
      ? (action) => {
          if (action.action === "activate_model") onTrigger(preset.id)
        }
      : undefined,
  })

  if (st.advancedOpen) renderAdvancedDialog(frame, st, tel, cfg, advancedActions)
}
