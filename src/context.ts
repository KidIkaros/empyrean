/* The application context: what state exists, the tab vocabulary, and the factory for a
 * fresh one. Everything behavioral lives in app-actions.ts; everything presentational in
 * index.ts and the views. This module is the shared vocabulary both sides compile against,
 * which is what keeps the dependency direction one-way: context <- actions <- composition. */
import { type BindMode, loadUserConfig, PATHS, type RadTuiUserConfig, saveUserConfig, telemetryModeTimings } from "./config.ts"
import { findRadcoreBin, runRadcorePreflight, startRadcoreWatch } from "./radcore.ts"
import {
  canUseNativeFleetForPreset,
  discoverConvertSources,
  discoverPresets,
  discoverRecipes,
  getDisplayHost,
  loadBenchScorecard,
  manageFleetModel,
  pollTelemetry,
  probePortlessUrl,
  radcorePayloadToTelemetry,
  resolveBindHost,
  runRadAutotune,
  runRadConvertPlanCheck,
  diagnoseServerStartFailure,
  startRadianceServer,
  stopRadianceServer,
  telemetryAuthBackoffMs,
  testRadianceApi,
  verifyFleetHasModel,
  type TelemetrySnapshot,
} from "./system.ts"
import { createInitialChatState, renderChatView } from "./views/chat.ts"
import {
  createInitialConvertState,
  getEffectiveQuantFlags,
  runConvertPreflight,
  startConversion,
  syncSelectedConvertSource,
} from "./views/convert.ts"
import {
  createInitialDownloadState,
  type DownloadState,
  inspectSelectedRepo,
  loadDynamicFeed,
  rebuildDownloadPlan,
  startHfDownload,
} from "./views/download.ts"
import {
  createInitialHubState,
  cycleCategoryFilter,
  cycleFitFilter,
  cycleSortMode,
  getHubFitRows,
  type HubState,
  renderHubView,
} from "./views/hub.ts"
import { type LogsBenchState, refreshLogsState, renderLogsBenchView } from "./views/logs.ts"
import { matchFleetEntry, type ModelsState, renderModelsView } from "./views/models.ts"
import {
  createInitialNetworkState,
  cycleVallumMode,
  getRemoteCopyCommand,
  getVallumCopyCommand,
  launchVallumPairing,
  renderNetworkView,
  toggleRandomApiKey,
  toggleVallumTunnelServer,
} from "./views/network.ts"
import {
  buildSettingsRows,
  createInitialSettingsState,
  cycleAgentAccess,
  cycleTelemetryMode,
  renderSettingsView,
} from "./views/settings.ts"
import {
  createInitialPaletteState,
  type PaletteAction,
  type PaletteState,
  renderCommandPalette,
} from "./views/palette.ts"

export type WorkspaceTabId = "models" | "network" | "chat" | "hub" | "logs" | "settings"
export type ScreenId = WorkspaceTabId | "home" | "download" | "convert"

export interface RadTuiAppContext {
  screen: ScreenId
  helpOpen: boolean
  /** a modal confirm for destructive actions launched outside key-driven flow
   * (the command palette) — the palette-idiomatic form of the two-step:
   * Enter/y executes, Esc/n cancels */
  confirmDialog: { title: string; message: string; onConfirm: () => void } | null
  toast: string
  toastAt: number
  userConfig: RadTuiUserConfig
  telemetry: TelemetrySnapshot
  models: ModelsState
  chat: ReturnType<typeof createInitialChatState>
  download: DownloadState
  convert: ReturnType<typeof createInitialConvertState>
  hub: HubState
  palette: PaletteState
  network: ReturnType<typeof createInitialNetworkState>
  settings: ReturnType<typeof createInitialSettingsState>
  logs: LogsBenchState
}

export function getActiveWorkspaceTab(screen: ScreenId): WorkspaceTabId {
  if (screen === "network") return "network"
  if (screen === "chat") return "chat"
  if (screen === "hub" || screen === "download" || screen === "convert") return "hub"
  if (screen === "logs") return "logs"
  if (screen === "settings") return "settings"
  return "models"
}

export function createAppContext(): RadTuiAppContext {
  const userConfig = loadUserConfig()
  const presets = discoverPresets()
  const recipes = discoverRecipes()
  const convertSources = discoverConvertSources(recipes)
  const scorecard = loadBenchScorecard()

  const telemetry: TelemetrySnapshot = {
    timestamp: Date.now(),
    vramUsedBytes: 0,
    vramTotalBytes: 17095983104,
    vramRatio: 0,
    serverRunning: false,
    serverPid: null,
    serverTarget: "",
    serverHost: "127.0.0.1",
    serverPort: userConfig.port,
    healthOk: false,
    authRequired: false,
    apiReady: false,
    loadedModelId: "",
    loadedMaxCtx: 0,
    loadSeconds: null,
    liveStats: null,
    fleet: null,
    memory: null,
    portlessUrl: "",
    tailscaleOnline: false,
    tailscaleIp: "",
    tailscaleHost: "",
    tailscaleDnsName: "",
    tailscaleHttpsUrl: "",
    tailscalePeers: [],
    lanIp: "127.0.0.1",
    vallumAvailable: Boolean(findRadcoreBin()),
    gpuBusyPercent: null,
    gpuTempC: null,
    gpuPowerWatts: null,
    decodeTpsHistory: [],
    vramGiBHistory: [],
    ufwEnabled: false,
    tunnelRunning: false,
    tunnelMode: "standby",
    tunnelSuite: "0x0007 (PostLatticeDecaf448Dual)",
    tunnelPublicLine: "",
    tunnelAuthorizedPeers: 0,
    tunnelListenAddr: "",
    tunnelTargetAddr: "",
  }

  const logsState: LogsBenchState = {
    scorecard,
    logLines: [],
    lastLogRefresh: 0,
    logFilter: "all",
  }
  refreshLogsState(logsState)

  return {
    screen: "models",
    helpOpen: false,
    confirmDialog: null,
    toast: "",
    toastAt: 0,
    userConfig,
    telemetry,
    models: {
      presets,
      selectedId: presets[0]?.id ?? "",
      liveFocusDone: false,
      showExtraRad: false,
      advancedOpen: false,
      busyMessage: "",
      returnToNetworkAfterStart: false,
      filterQuery: "",
      filterActive: false,
    },
    chat: createInitialChatState(),
    download: createInitialDownloadState(recipes, userConfig.autoConvertDownloads),
    convert: createInitialConvertState(convertSources, recipes),
    hub: createInitialHubState("fit"),
    palette: createInitialPaletteState(),
    network: createInitialNetworkState(userConfig.bindMode),
    settings: createInitialSettingsState(),
    logs: logsState,
  }
}
