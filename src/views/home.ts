import { createStateStore, type Spec } from "@json-render/core"
import { center, drawBox, type Frame, Listbox, type Rect, split, text, truncate } from "tui"
import { type RadTuiUserConfig } from "../config.ts"
import { renderGenUiSpec } from "../genui/renderer.ts"
import { buildEndpointInfo, type PresetItem, type TelemetrySnapshot } from "../system.ts"

export interface HomeState {
  selectedAction: string
}

export interface HomeMenuItem {
  value: string
  label: string
  hint: string
}

export function getHomeMenuItems(
  tel: TelemetrySnapshot,
  presets: PresetItem[],
  cfg?: RadTuiUserConfig,
): HomeMenuItem[] {
  const activePreset = presets.find(
    (p) => p.id === tel.serverTarget || p.modelId === tel.loadedModelId || p.radPath === tel.serverTarget,
  )
  const activeName = activePreset?.friendlyName || tel.loadedModelId || tel.serverTarget || "model"

  if (tel.serverRunning) {
    const netHint =
      tel.serverHost === "127.0.0.1"
        ? tel.tailscaleHttpsUrl
          ? "HTTPS Tailnet Active"
          : "Local Only — click to expose"
        : cfg
          ? `${cfg.bindMode === "tailnet" ? "Tailnet" : "LAN"} ${buildEndpointInfo(cfg, tel).host}:${tel.serverPort}`
          : tel.lanIp && tel.lanIp !== "127.0.0.1"
            ? `LAN ${tel.lanIp}:${tel.serverPort}`
            : tel.tailscaleIp
              ? `Tailnet ${tel.tailscaleIp}:${tel.serverPort}`
              : `Live on :${tel.serverPort}`
    if (tel.fleet) {
      return [
        {
          value: "models",
          label: "▶   Pick / Switch Fleet Model",
          hint: "Browse all PC & SSD .rad models, warm any model on demand, or auto-tune & add new ones.",
        },
        {
          value: "chat",
          label: activeName ? `💬  Chat with ${activeName}` : "💬  Chat (wakes default model)",
          hint: "Talk directly in the terminal with streaming replies and optional visual UI cards.",
        },
        {
          value: "network",
          label: `🌐  Share / Copy API URL (${netHint})`,
          hint: "Copy your live HTTPS Tailnet / OpenAI / Hermes URL or toggle access modes.",
        },
        {
          value: "download",
          label: "⬇   Download from Hugging Face (Live + Auto-Tune)",
          hint: "Browse live HF feeds or search any repo; auto-converts & tunes into Fleet.",
        },
        {
          value: "convert",
          label: "📦  Convert a Downloaded Model",
          hint: "Guided 3-step wizard to pack a Hugging Face or GGUF model into a .rad container.",
        },
        {
          value: "logs",
          label: "📊  Speed Scorecard & Logs",
          hint: "See benchmark speeds, live queue/cache health, and server activity logs.",
        },
        {
          value: "stop",
          label: "■   Stop Fleet Daemon",
          hint: "Gracefully drain and shut down the background Fleet server.",
        },
      ]
    }
    return [
      {
        value: "chat",
        label: `💬  Chat with ${activeName}`,
        hint: "Talk directly in the terminal with streaming replies and optional visual UI cards.",
      },
      {
        value: "network",
        label: `🌐  Share / Copy API URL (${netHint})`,
        hint: "Copy your live OpenAI / Hermes URL or switch between Local, Tailscale, LAN, and Vallum.",
      },
      {
        value: "stop",
        label: `■   Stop Running Model (${activeName})`,
        hint: "Shut down the background server cleanly and free all GPU memory.",
      },
      {
        value: "models",
        label: "▶   Switch AI Model",
        hint: "Pick a different tuned preset (Qwen 3.8 27B, Gemma 4 E4B, Qwen 4 35B) or .rad file.",
      },
      {
        value: "download",
        label: "⬇   Download from Hugging Face (Auto-Convert)",
        hint: "Pull models via hf CLI and automatically convert non-.rad weights into .rad.",
      },
      {
        value: "convert",
        label: "📦  Convert a Downloaded Model",
        hint: "Guided 3-step wizard to pack a Hugging Face or GGUF model into a .rad container.",
      },
      {
        value: "logs",
        label: "📊  Speed Scorecard & Logs",
        hint: "See how models performed on your RX 9060 XT and view server activity logs.",
      },
    ]
  }

  return [
    {
      value: "models",
      label: "▶   Start an AI Model",
      hint: "Recommended: Qwen 3.8 27B (best for Hermes & coding, fits 100% on GPU).",
    },
    {
      value: "network",
      label: "🌐  Share on Tailscale / LAN (Setup & Start)",
      hint: "Pick Tailscale, Home LAN, or Vallum first, then choose a model to start serving.",
    },
    {
      value: "download",
      label: "⬇   Download from Hugging Face (Auto-Convert)",
      hint: "Search or pull any Hugging Face repo via hf CLI; auto-converts non-.rad weights to .rad.",
    },
    {
      value: "convert",
      label: "📦  Convert a Downloaded Model",
      hint: "Guided 3-step wizard to turn a local Hugging Face or GGUF folder into .rad.",
    },
    {
      value: "logs",
      label: "📊  Speed Scorecard & Logs",
      hint: "Compare real RX 9060 XT model speeds and check background server logs.",
    },
    {
      value: "chat",
      label: "💬  Chat (start a model first)",
      hint: "Available once a model is running — or press [s] inside Chat to start Qwen 3.8 27B.",
    },
  ]
}

export function renderHomeView(
  frame: Frame,
  rect: Rect,
  st: HomeState,
  tel: TelemetrySnapshot,
  cfg: RadTuiUserConfig,
  presets: PresetItem[],
  onSelect: (action: string) => void,
): void {
  const maxW = Math.min(88, Math.max(50, rect.columns - 4))
  const maxH = Math.min(26, rect.rows)
  const container = center(rect, maxW, maxH)

  const [statusRect, , menuHeaderRect, menuBoxRect, , hintRect] = split(container, "rows", [6, 1, 1, 9, 1, 2])

  if (statusRect) {
    const usedGB = tel.vramUsedBytes / 1024 ** 3
    const totalGB = tel.vramTotalBytes / 1024 ** 3
    const endpoint = buildEndpointInfo(cfg, tel)
    const activePreset = presets.find(
      (p) => p.id === tel.serverTarget || p.modelId === tel.loadedModelId || p.radPath === tel.serverTarget,
    )
    const activeName = activePreset?.friendlyName || tel.loadedModelId || tel.serverTarget

    const statsBits: string[] = []
    if (tel.liveStats) {
      if (tel.liveStats.decodeTps > 0) statsBits.push(`${tel.liveStats.decodeTps.toFixed(1)} tok/s`)
      if (tel.liveStats.kvUtil > 0) statsBits.push(`KV ${(tel.liveStats.kvUtil * 100).toFixed(0)}%`)
      if (tel.liveStats.prefixHitRate > 0) statsBits.push(`Cache ${(tel.liveStats.prefixHitRate * 100).toFixed(0)}%`)
      if (tel.liveStats.draftAccept > 0) statsBits.push(`Draft ${(tel.liveStats.draftAccept * 100).toFixed(0)}%`)
      if (tel.liveStats.running > 0 || tel.liveStats.waiting > 0) {
        statsBits.push(
          `${tel.liveStats.running} active${tel.liveStats.waiting > 0 ? `, ${tel.liveStats.waiting} waiting` : ""}`,
        )
      }
    }
    const baseApiUrl = endpoint.portlessBaseUrl || endpoint.openAiBaseUrl
    const hasStall = Boolean(tel.liveStats?.stallAlert)
    const fleetOpen = tel.fleet?.models.find((m) => {
      const s = m.state.toLowerCase()
      return s === "resident" || s === "open"
    })
    const fleetLoading = tel.fleet?.models.find((m) => m.state.toLowerCase() === "loading")
    const statusLabel = tel.apiReady
      ? hasStall
        ? `⚠ ${tel.liveStats!.stallAlert}`
        : tel.fleet
          ? fleetOpen
            ? `Fleet (${activeName}) · ${statsBits.length > 0 ? statsBits.join(" · ") : baseApiUrl}`
            : fleetLoading
              ? `Fleet loading ${fleetLoading.id}${fleetLoading.loadPhase ? ` (${fleetLoading.loadPhase})` : ""}...`
              : `Fleet Standby · ${tel.fleet.models.length} models ready on demand (0 GB active)`
          : `Running ${activeName} · ${statsBits.length > 0 ? statsBits.join(" · ") : baseApiUrl}`
      : tel.serverRunning
        ? tel.authRequired
          ? `Running ${activeName || "model"} (API key required — press [k] in Share or set key)`
          : `Starting ${activeName || "model"} in the background...`
        : "No AI model running right now — pick an action below to begin"

    const tone = hasStall
      ? "warning"
      : tel.apiReady
        ? tel.fleet && !fleetOpen && fleetLoading
          ? "warning"
          : "success"
        : tel.serverRunning
          ? "warning"
          : "primary"
    const badgeStatus = hasStall
      ? "warn"
      : tel.apiReady
        ? tel.fleet && !fleetOpen && fleetLoading
          ? "warn"
          : "ok"
        : tel.serverRunning
          ? "warn"
          : "info"

    const spec: Spec = {
      root: "home-status",
      elements: {
        "home-status": {
          type: "Panel",
          props: {
            title: "RX 9060 XT Workstation",
            tone,
          },
          children: ["status-badge", "gpu-meter"],
        },
        "status-badge": {
          type: "StatusBadge",
          props: {
            label: statusLabel,
            status: badgeStatus,
          },
        },
        "gpu-meter": {
          type: "MeterBar",
          props: {
            label: "GPU Memory Used",
            value: usedGB,
            max: totalGB,
            unit: " GB",
            tone: tel.vramRatio > 0.9 ? "warning" : "primary",
          },
        },
      },
    }
    const store = createStateStore({})
    renderGenUiSpec({ spec, store, frame, rect: statusRect })
  }

  const items = getHomeMenuItems(tel, presets, cfg)
  if (!items.some((i) => i.value === st.selectedAction)) {
    st.selectedAction = items[0]?.value ?? "models"
  }

  if (menuHeaderRect) {
    text(frame, menuHeaderRect.x + 1, menuHeaderRect.y, "What would you like to do?", {
      ...frame.theme.selected,
      bold: true,
    })
  }

  if (menuBoxRect) {
    const inner = drawBox(frame.cells, menuBoxRect, {
      border: "rounded",
      style: frame.styles.style(frame.theme.border),
    })
    Listbox.Root(
      frame,
      {
        id: "home-menu",
        label: "Main Menu",
        items: items.map((i) => ({ value: i.value, label: i.label })),
        highlighted: st.selectedAction,
        value: st.selectedAction,
        activation: "manual",
        onHighlight: (val) => {
          st.selectedAction = val
        },
        onValueChange: (val) => {
          st.selectedAction = val
          onSelect(val)
        },
      },
      (root) => Listbox.Content(root, { ...inner, x: inner.x + 1, columns: Math.max(1, inner.columns - 2) }),
    )
  }

  if (hintRect) {
    const current = items.find((i) => i.value === st.selectedAction) ?? items[0]
    if (current) {
      text(frame, hintRect.x + 1, hintRect.y, truncate(current.hint, hintRect.columns - 2), frame.theme.muted)
    }
  }
}
