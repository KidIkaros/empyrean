import { drawBox, type Frame, Listbox, type Rect, split, text, truncate, wrap } from "tui"
import {
  PATHS,
  type RadTuiUserConfig,
  resolveRadianceApiKeyDetail,
  type TelemetryMode,
  telemetryModeTimings,
} from "../config.ts"
import type { TelemetrySnapshot } from "../system.ts"
import { shouldActivateListValue } from "../ui.ts"

export interface SettingsState {
  selectedId: string
  advancedOpen: boolean
  debugLine: string
}

export function createInitialSettingsState(): SettingsState {
  return {
    selectedId: "telemetry-mode",
    advancedOpen: false,
    debugLine: "",
  }
}

export interface SettingRow {
  id: string
  section: string
  label: string
  value: string
  detail: string
}

export function cycleTelemetryMode(cfg: RadTuiUserConfig): TelemetryMode {
  const order: TelemetryMode[] = ["passive", "normal", "debug"]
  const next = order[(order.indexOf(cfg.telemetryMode) + 1) % order.length]!
  cfg.telemetryMode = next
  return next
}

export function cycleAgentAccess(cfg: RadTuiUserConfig): RadTuiUserConfig["agentAccess"] {
  const order: Array<RadTuiUserConfig["agentAccess"]> = ["full", "readonly", "off"]
  const next = order[(order.indexOf(cfg.agentAccess) + 1) % order.length]!
  cfg.agentAccess = next
  return next
}

function telemetryValue(mode: TelemetryMode): string {
  if (mode === "passive") return "passive · no HTTP probes"
  if (mode === "debug") return "debug · API every 1.2s"
  return "normal · API every 5s"
}

function telemetryDetail(mode: TelemetryMode): string {
  if (mode === "passive") {
    return "Passive mode never probes Empyrean over HTTP automatically. radtui uses sysfs GPU data, process/PID state, and local logs only. Manual diagnostics still probe when you explicitly run them."
  }
  if (mode === "debug") {
    return "Debug mode keeps authenticated API telemetry at a fast 1.2 second cadence and is intended for active troubleshooting. It can expose timing noise and should not be the everyday mode."
  }
  return "Normal mode uses the radcore watcher with a 5 second authenticated API cadence. If the key is missing or wrong, protected probes back off instead of filling the server log with 401s."
}

function keySourceLabel(cfg: RadTuiUserConfig): string {
  const resolved = resolveRadianceApiKeyDetail(cfg.apiKey)
  if (resolved.source === "configured") return "radtui config"
  if (resolved.source === "process-env") return "process env"
  if (resolved.source === "fleet-env") return "fleet.env"
  if (resolved.source === "radtui-env") return "radtui env"
  return "missing"
}

function memoryValue(tel: TelemetrySnapshot | null): string {
  const mem = tel?.memory
  if (!mem) return "…"
  if (!mem.configured) return "off · stateless serving"
  if (!mem.reachable) return "sidecar unreachable!"
  if (mem.compactorErrors > 0) return `on · compactor failing (${mem.compactorErrors}×)`
  if (mem.entries > 0) return `on · ${mem.entries} entries`
  return "on · empty archive"
}

function memoryDetail(tel: TelemetrySnapshot | null): string {
  const mem = tel?.memory
  if (!mem) {
    return "Long-term memory state has not been probed yet. When the fleet reports it, this row shows whether chat is memory-augmented and what the archive holds."
  }
  if (!mem.configured) {
    return "Radiance serves chat statelessly: nothing is remembered across requests. Long-term memory is enabled by declaring server.memory-url in fleet.yaml (text surgery only) and running scripts/rad-memory serve on this machine. radtui does not edit fleet.yaml for you."
  }
  if (!mem.reachable) {
    return `The fleet declares memory at ${mem.url} but the sidecar cannot be reached, so requests are serving WITHOUT memory right now. Start it with scripts/rad-memory serve; serving is never blocked by memory being down.`
  }
  const parts = [
    `Archive holds ${mem.entries} entries (${mem.messages} messages, ${mem.summaries} summaries)`,
    mem.namespaces.length ? `in namespaces: ${mem.namespaces.join(", ")}` : "in one namespace",
    `${mem.augments} augmentations and ${mem.archives} archived answers since the sidecar started`,
  ]
  const tail = mem.compactorErrors > 0
    ? ` WARNING: the compactor has failed ${mem.compactorErrors} time(s) — most recently "${mem.compactorErrorLast.slice(0, 140)}". Archiving still works, but conversations are never compressed, so the archive grows unboundedly and retrieval quality decays. The usual cause is upstream auth: the sidecar's fallback key must be a full Bearer header (fixed in current radiance scripts/rad-memory — restart rad-memory.service).`
    : " Retrieval and forgetting stay deliberate operator acts: scripts/rad-memory ask|forget."
  return parts.join("; ") + "." + tail
}

export function buildSettingsRows(cfg: RadTuiUserConfig, st: SettingsState, tel: TelemetrySnapshot | null = null): SettingRow[] {
  const rows: SettingRow[] = [
    {
      id: "telemetry-mode",
      section: "General",
      label: "Telemetry probes",
      value: telemetryValue(cfg.telemetryMode),
      detail: telemetryDetail(cfg.telemetryMode),
    },
    {
      id: "visual-cards",
      section: "General",
      label: "Visual chat cards",
      value: cfg.genUiEnabled ? "on" : "off",
      detail: "Controls whether the chat playground renders model-generated UI cards. This is a presentation preference; it does not change model behavior.",
    },
    {
      id: "agent-access",
      section: "General",
      label: "Agent control socket",
      value: `${cfg.agentAccess} · next launch`,
      detail: "Controls the local automation socket. full allows agents to act, readonly permits snapshots but denies actions, and off does not open the socket. Changing it is saved now and applies when radtui starts again.",
    },
    {
      id: "bind-mode",
      section: "Serving",
      label: "Network access",
      value: cfg.bindMode,
      detail: "Chooses who can reach Radiance. The Access tab applies this safely and can rebind a running server; selecting this row jumps there instead of hiding a second rebinding implementation here.",
    },
    {
      id: "api-key",
      section: "Serving",
      label: "API key source",
      value: keySourceLabel(cfg),
      detail: "Shows where clients are getting the bearer key without printing it. fleet.env is normally the server's current key material. Keys are minted server-side in the Access tab's keys surface; the keys surface itself resolves this same chain.",
    },
    {
      id: "memory-status",
      section: "Memory",
      label: "Long-term memory",
      value: memoryValue(tel),
      detail: memoryDetail(tel),
    },
    {
      id: "context",
      section: "Serving",
      label: "Context override",
      value: cfg.ctxOverride ? `${Math.round(cfg.ctxOverride / 1024)}K` : "preset default",
      detail: "Legacy single-model serving override. Native fleet entries remain authoritative for their own tuned context lengths.",
    },
    {
      id: "kv-cache",
      section: "Serving",
      label: "KV cache override",
      value: cfg.kvOverride || "preset default",
      detail: "Legacy single-model serving override. Fleet-native models should normally keep the dtype measured and written by rad-autotune.",
    },
    {
      id: "auto-convert",
      section: "Library",
      label: "Auto-convert downloads",
      value: cfg.autoConvertDownloads ? "on" : "off",
      detail: "When enabled, Hugging Face downloads that are not already Radiance containers are planned into .rad conversion automatically.",
    },
    {
      id: "auto-tune",
      section: "Library",
      label: "Auto-tune conversions",
      value: cfg.autoTuneDownloads ? "on" : "off",
      detail: "When enabled, freshly converted containers can be measured and registered through rad-autotune instead of requiring a separate manual pass.",
    },
    {
      id: "advanced",
      section: "Advanced",
      label: "Advanced & debug section",
      value: st.advancedOpen ? "shown" : "hidden",
      detail: "Opens the diagnostics wall. These controls are for explicit troubleshooting and are not part of the normal operator path.",
    },
  ]
  if (st.advancedOpen) {
    rows.push({
      id: "debug-probe",
      section: "Debug",
      label: "Run live API probe",
      value: st.debugLine ? "last result below" : "manual",
      detail: "Runs an explicit authenticated /health, /v1/models, /stats, and short streaming reply probe. This is manual diagnostics; even Passive mode permits it because you asked for it.",
    })
  }
  return rows
}

export function renderSettingsView(
  frame: Frame,
  rect: Rect,
  st: SettingsState,
  cfg: RadTuiUserConfig,
  tel: TelemetrySnapshot,
  onTrigger: (id: string) => void,
): void {
  const leftW = Math.max(38, Math.min(50, Math.floor(rect.columns * 0.44)))
  const [leftRect, rightRect] = split(rect, "columns", [leftW, -1], 2)
  if (!leftRect || !rightRect) return

  const rows = buildSettingsRows(cfg, st, tel)
  if (!rows.some((r) => r.id === st.selectedId)) st.selectedId = rows[0]?.id ?? ""
  const selected = rows.find((r) => r.id === st.selectedId) ?? rows[0]

  const listInner = drawBox(frame.cells, leftRect, {
    border: "rounded",
    title: " Settings ",
    style: frame.styles.style(frame.theme.border),
    titleStyle: frame.styles.style({ ...frame.theme.primary, bold: true }),
  })
  Listbox.Root(
    frame,
    {
          typeahead: false,
      id: "settings-list",
      label: "Settings",
      activation: "manual",
      items: rows.map((r) => ({
        value: r.id,
        label: `[${r.section}] ${r.label} — ${r.value}`,
      })),
      highlighted: st.selectedId,
      value: st.selectedId,
      onHighlight: (val) => {
        st.selectedId = val
      },
      onValueChange: (val, details) => {
        if (shouldActivateListValue(st, val, details)) onTrigger(val)
      },
    },
    (root) => Listbox.Content(root, { ...listInner, x: listInner.x + 1, columns: Math.max(1, listInner.columns - 2) }),
  )

  const detailInner = drawBox(frame.cells, rightRect, {
    border: "rounded",
    title: selected ? ` ${selected.label} ` : " Details ",
    style: frame.styles.style(frame.theme.border),
    titleStyle: frame.styles.style({ ...frame.theme.info, bold: true }),
  })
  if (!selected) return

  const width = Math.max(12, detailInner.columns - 2)
  let y = detailInner.y
  const line = (value: string, style?: Parameters<typeof text>[4]) => {
    if (y >= detailInner.y + detailInner.rows) return
    text(frame, detailInner.x + 1, y, truncate(value, width), style)
    y += 1
  }
  const paragraph = (value: string, style?: Parameters<typeof text>[4]) => {
    for (const part of wrap(value, width)) line(part, style)
  }

  line(`Current: ${selected.value}`, frame.theme.primary)
  y += 1
  paragraph(selected.detail)
  y += 1

  const timings = telemetryModeTimings(cfg.telemetryMode)
  line("Telemetry truth", { ...frame.theme.info, bold: true })
  line(`mode: ${telemetryValue(cfg.telemetryMode)}`)
  line(
    `automatic watcher: ${timings.watcherIntervalMs ? `${(timings.watcherIntervalMs / 1000).toFixed(1)}s cadence` : "off"}${cfg.telemetryMode === "passive" ? " · HTTP off" : ""}`,
  )
  line(`key source: ${keySourceLabel(cfg)} (secret never shown)`)
  const apiState = cfg.telemetryMode === "passive" && !tel.apiReady
    ? "not probed automatically"
    : tel.apiReady
      ? "ready"
      : tel.authRequired
        ? "unauthorized"
        : tel.serverRunning
          ? "server process present"
          : "server stopped"
  line(`api state: ${apiState}`, tel.authRequired ? frame.theme.destructive : undefined)
  line(`configured port: ${cfg.port}`)
  line(`hf downloads: ${cfg.hfDownloadDir}`)
  line(`rad output: ${PATHS.defaultRadOutDir}`)

  if (st.advancedOpen) {
    y += 1
    line("Debug", { ...frame.theme.warning, bold: true })
    line("401/403 backoff: 5s → 15s → 30s → 60s")
    paragraph("Auth backoff only throttles protected API probes. GPU/process/log telemetry remains live, and a successful later probe clears the backoff.")
    if (st.debugLine) {
      y += 1
      paragraph(`Last probe: ${st.debugLine}`, st.debugLine.startsWith("PASS") ? frame.theme.success : frame.theme.warning)
    }
  }
}
