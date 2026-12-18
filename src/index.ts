#!/usr/bin/env -S node --no-warnings
import { join } from "node:path"
import { appendFileSync, existsSync, mkdirSync, renameSync, statSync } from "node:fs"
import {
  type AppOptions,
  defaultTheme,
  Dialog,
  drawHelp,
  type Frame,
  type Key,
  matchesShortcut,
  runApp,
  split,
  Tabs,
  text,
  type Theme,
  truncate,
} from "tui"
import { agentServer } from "tui/agent"
import { dispatchCliSubcommand, formatHelpText } from "./cli.ts"
import { ActionRegistry } from "./keys.ts"
import { type BindMode, loadUserConfig, PATHS, type RadTuiUserConfig, saveUserConfig, telemetryModeTimings } from "./config.ts"
import { type RenderedAction } from "./genui/renderer.ts"
import { searchHfModels } from "./hf.ts"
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
import { renderSemanticButton } from "./ui.ts"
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

const WORKSPACE_TABS: ReadonlyArray<{ value: WorkspaceTabId; label: string }> = [
  { value: "models", label: " [1] Models " },
  { value: "network", label: " [2] Access " },
  { value: "chat", label: " [3] Chat " },
  { value: "hub", label: " [4] Library " },
  { value: "logs", label: " [5] Monitor " },
  { value: "settings", label: " [6] Settings " },
]

const COMPACT_WORKSPACE_TABS: ReadonlyArray<{ value: WorkspaceTabId; label: string }> = [
  { value: "models", label: "[1]Models" },
  { value: "network", label: "[2]Access" },
  { value: "chat", label: "[3]Chat" },
  { value: "hub", label: "[4]Library" },
  { value: "logs", label: "[5]Monitor" },
  { value: "settings", label: "[6]Settings" },
]

export const RADIANCE_THEME: Theme = {
  ...defaultTheme,
  primary: { fg: "#ffb224", bold: true },
  info: { fg: "#38bdf8" },
  success: { fg: "#4ade80", bold: true },
  warning: { fg: "#facc15" },
  destructive: { fg: "#f87171", bold: true },
  border: { fg: "#52525b" },
  focusBorder: { fg: "#ffb224", bold: true },
  highlight: { fg: "#18181b", bg: "#ffb224", bold: true },
  selected: { fg: "#f4f4f5", bold: true },
  active: { fg: "#ffb224", bold: true },
  code: { fg: "#7dd3fc" },
}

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

export function createRadTuiApp(
  ctx: RadTuiAppContext,
  hooks?: {
    redraw?: () => void
    stop?: () => void
    headless?: boolean
    /** Test harnesses may enable mouse routing explicitly; interactive mode defaults on. */
    mouse?: boolean
  },
): AppOptions {
  let latestFrame: Frame | null = null

  const refreshLibrary = () => {
    ctx.models.presets = discoverPresets()
    ctx.convert.sources = discoverConvertSources(ctx.convert.recipes)
  }

  const notify = (msg: string) => {
    ctx.toast = msg
    ctx.toastAt = Date.now()
    hooks?.redraw?.()
  }

  const triggerTelemetryRefresh = async () => {
    const snap = await pollTelemetry(
      ctx.userConfig.port,
      ctx.userConfig.apiKey,
      ctx.userConfig.vallum.binPath,
      ctx.userConfig.portlessName,
      { includeApi: ctx.userConfig.telemetryMode !== "passive" },
    )
    ctx.telemetry = snap
    if (getActiveWorkspaceTab(ctx.screen) === "logs") refreshLogsState(ctx.logs)
    hooks?.redraw?.()
  }

  const switchWorkspaceTab = (tab: WorkspaceTabId, subMode?: "convert" | "hf") => {
    ctx.models.filterActive = false
    ctx.models.advancedOpen = false
    ctx.toast = ""
    if (tab === "hub" && subMode) {
      ctx.hub.mode = subMode
    } else if (ctx.screen === "download") {
      ctx.hub.mode = "hf"
    } else if (ctx.screen === "convert") {
      ctx.hub.mode = "convert"
    }
    ctx.screen = tab
    if (tab === "logs") refreshLogsState(ctx.logs)
    if ((tab === "models" || tab === "hub") && !hooks?.headless) refreshLibrary()
    if (tab === "hub" && ctx.hub.mode === "hf" && !hooks?.headless && !ctx.download.feedLoaded && !ctx.download.searching) {
      void loadDynamicFeed(ctx.download, ctx.download.feedTab, () => hooks?.redraw?.())
    }
    hooks?.redraw?.()
  }

  const setHubMode = (nextMode: "fit" | "convert" | "hf") => {
    if (ctx.hub.mode === nextMode) return
    ctx.hub.mode = nextMode
    if (nextMode === "hf" && !hooks?.headless && !ctx.download.feedLoaded && !ctx.download.searching) {
      void loadDynamicFeed(ctx.download, ctx.download.feedTab, () => hooks?.redraw?.())
    }
    notify(`Hub & Convert: ${nextMode === "fit" ? "Hardware Fit (llmfit)" : nextMode === "convert" ? "Local Convert (.rad)" : "Hugging Face Hub"}`)
  }

  const startDownloadAndRefresh = () => {
    startHfDownload(ctx.download, ctx.userConfig, () => hooks?.redraw?.(), (radPath) => {
      refreshLibrary()
      void triggerTelemetryRefresh()
      notify(`Ready to serve: ${radPath}`)
    })
  }

  const autotuneModelById = (targetId: string) => {
    const preset = ctx.models.presets.find((p) => p.id === targetId)
    if (!preset?.radPath) {
      notify("Select a local .rad model (not the Fleet meta-entry) to auto-tune.")
      return
    }
    const friendly = preset.friendlyName || targetId
    ctx.models.busyMessage = `Auto-tuning ${friendly} for RX 9060 XT...`
    notify(`Running native rad-autotune on ${friendly}...`)
    runRadAutotune(
      preset.radPath,
      {
        targetCtx: ctx.userConfig.ctxOverride ?? 65536,
        fleetYaml: PATHS.fleetYaml,
        apply: true,
      },
      (line) => {
        ctx.models.busyMessage = line
        hooks?.redraw?.()
      },
      (res) => {
        ctx.models.busyMessage = ""
        refreshLibrary()
        void triggerTelemetryRefresh()
        if (!res.ok) {
          /* surface the binary's own diagnosis — "exit 1" alone is a dead end for the user */
          const why = res.lastLine ? `: ${res.lastLine.slice(0, 160)}` : ` (exit ${res.code})`
          notify(`Auto-tune failed${why}`)
          return
        }
        /* The chain (yaml apply, runtime render, script reload, server accept) is not the
         * truth — the live fleet API is. Verify before claiming anything, because the
         * silent version of this failure cost the user a session of dead clicks. */
        if (!preset.radPath) {
          notify(`Auto-tuned ${friendly}.`)
          return
        }
        const radPath = preset.radPath
        ctx.models.busyMessage = `Verifying ${friendly} reached the live fleet...`
        hooks?.redraw?.()
        void verifyFleetHasModel(ctx.userConfig, ctx.telemetry, PATHS.fleetYaml, radPath).then((v) => {
          ctx.models.busyMessage = ""
          void triggerTelemetryRefresh()
          if (v.found) {
            notify(`${friendly} is live in the fleet — Enter warms it into VRAM.`)
          } else if (!res.reloadOk && res.reloadDetail) {
            notify(`Added to fleet.yaml but NOT serving: fleet reload failed (${res.reloadDetail.split("\n")[0]})`)
          } else {
            notify(`Added to fleet.yaml but NOT serving: ${v.detail}`)
          }
          hooks?.redraw?.()
        })
      },
    )
  }

  const unloadResidentFleetModel = () => {
    if (!ctx.telemetry.fleet) {
      notify("Unload is only used in Fleet mode (use [x] to stop a single-model server).")
      return
    }
    const resident = ctx.telemetry.fleet.models.find((m) => {
      const s = m.state.toLowerCase()
      return s === "resident" || s === "open"
    })
    if (!resident) {
      notify("All Fleet models are already unloaded (0 GB standby).")
      return
    }
    ctx.models.busyMessage = `Unloading ${resident.id} to standby...`
    notify(`Unloading ${resident.id}...`)
    void manageFleetModel(ctx.userConfig, ctx.telemetry, resident.id, "unload").then((res) => {
      ctx.models.busyMessage = ""
      void triggerTelemetryRefresh()
      notify(res.ok ? `Unloaded ${resident.id} cleanly` : `Unload failed: ${res.message}`)
    })
  }

  const launchTargetModel = (targetId: string, friendly: string, autoWarmFleetId?: string) => {
    const preset = ctx.models.presets.find((p) => p.id === targetId)
    const rawTarget =
      preset?.sourceType === "rad" &&
      preset.radPath &&
      !["qwen38", "gemma4", "qwen4", "qwen4-df2", "fleet"].includes(preset.id)
        ? preset.radPath
        : targetId
    const displayHost = getDisplayHost(ctx.userConfig.bindMode, ctx.telemetry)
    const effectiveTarget = autoWarmFleetId ? "fleet" : rawTarget
    const cleanProgress = (line: string) => line.replace(/\b0\.0\.0\.0\b/g, displayHost)
    ctx.models.busyMessage = autoWarmFleetId
      ? `Starting Radiance & warming ${friendly} on ${displayHost}:${ctx.userConfig.port}...`
      : `Starting ${friendly} on ${displayHost}:${ctx.userConfig.port} (~35–95s)...`
    notify(`Starting ${friendly}...`)
    startRadianceServer(
      effectiveTarget,
      ctx.userConfig,
      ctx.telemetry,
      (line) => {
        ctx.models.busyMessage = cleanProgress(line)
        hooks?.redraw?.()
      },
      (code) => {
        if (code === 0 && autoWarmFleetId) {
          ctx.models.busyMessage = `Warming ${friendly} into VRAM...`
          hooks?.redraw?.()
          const warmTel = {
            ...ctx.telemetry,
            serverRunning: true,
            serverHost: resolveBindHost(ctx.userConfig.bindMode, ctx.telemetry),
            serverPort: ctx.userConfig.port,
          }
          void manageFleetModel(ctx.userConfig, warmTel, autoWarmFleetId, "load").then((res) => {
            ctx.models.busyMessage = res.ok ? "" : `Warm failed: ${res.message}`
            if (res.ok) {
              if (ctx.models.returnToNetworkAfterStart) {
                ctx.models.returnToNetworkAfterStart = false
                ctx.screen = "network"
              } else {
                notify(`${friendly} is live on http://${displayHost}:${ctx.userConfig.port}/v1!`)
              }
            } else {
              notify(`Could not warm ${friendly}: ${res.message}`)
            }
            void triggerTelemetryRefresh()
          })
          return
        }
        if (code !== 0) {
          /* the exit code alone is a dead end — surface the engine's own fatal line */
          notify(`Could not start: ${diagnoseServerStartFailure()}`)
        }
        ctx.models.busyMessage = code === 0 ? "" : `Could not start (${code})`
        if (code === 0) {
          if (ctx.models.returnToNetworkAfterStart) {
            ctx.models.returnToNetworkAfterStart = false
            ctx.screen = "network"
          } else {
            notify(`${friendly} is ready on http://${displayHost}:${ctx.userConfig.port}/v1!`)
          }
        }
        void triggerTelemetryRefresh()
      },
    )
  }

  const reloadFleetAndWarm = (preset: { id: string; radPath?: string; friendlyName?: string }) => {
    const friendly = preset.friendlyName || preset.id
    ctx.models.busyMessage = `Reloading fleet.yaml into the server...`
    notify(`Reloading the fleet so ${friendly} can serve...`)
    hooks?.redraw?.()
    void (async () => {
      const { execFile } = await import("node:child_process")
      const { promisify } = await import("node:util")
      const execFileAsync = promisify(execFile)
      let reloadOk = false
      let detail = ""
      try {
        const r = await execFileAsync("bash", [PATHS.serveScript, "reload"], { timeout: 15000 })
        reloadOk = true
        detail = [r.stdout, r.stderr].filter(Boolean).join("\n").trim()
      } catch (err) {
        const e = err as { stdout?: string; stderr?: string; message?: string }
        detail = [e.stdout, e.stderr, e.message].filter(Boolean).join("\n").trim()
      }
      if (!reloadOk) {
        ctx.models.busyMessage = ""
        notify(`Fleet reload failed: ${detail.split("\n")[0] || "unknown"} — restart with 'rx9060xt-serve.sh start fleet'`)
        hooks?.redraw?.()
        return
      }
      if (!preset.radPath) {
        ctx.models.busyMessage = ""
        notify(`Fleet reloaded.`)
        void triggerTelemetryRefresh()
        hooks?.redraw?.()
        return
      }
      const v = await verifyFleetHasModel(ctx.userConfig, ctx.telemetry, PATHS.fleetYaml, preset.radPath)
      ctx.models.busyMessage = ""
      void triggerTelemetryRefresh()
      if (v.found) {
        ctx.models.busyMessage = `Warming ${friendly} into VRAM...`
        hooks?.redraw?.()
        const res = await manageFleetModel(ctx.userConfig, ctx.telemetry, v.entryId, "load")
        ctx.models.busyMessage = ""
        void triggerTelemetryRefresh()
        notify(res.ok ? `${friendly} is live!` : `Could not warm ${friendly}: ${res.message}`)
      } else {
        notify(`Reloaded, but ${friendly} is still not served — restart with 'rx9060xt-serve.sh start fleet'`)
      }
      hooks?.redraw?.()
    })()
  }

  const startModelById = (targetId: string) => {
    const preset = ctx.models.presets.find((p) => p.id === targetId)
    const friendly = preset?.friendlyName ?? targetId
    const canNativeAutoSwitch = canUseNativeFleetForPreset(preset, ctx.userConfig)

    if (ctx.telemetry.fleet) {
      const fm = preset ? matchFleetEntry(preset, ctx.telemetry) : undefined
      if (fm) {
        const state = fm.state.toLowerCase()
        if (state === "resident" || state === "open") {
          ctx.screen = "chat"
          notify(`Chatting with ${friendly}`)
          hooks?.redraw?.()
          return
        }
        if (state === "loading") {
          notify(`${friendly} is still loading into VRAM...`)
          return
        }
        ctx.models.busyMessage = `Warming ${friendly} into VRAM...`
        notify(`Warming ${friendly} into VRAM...`)
        void manageFleetModel(ctx.userConfig, ctx.telemetry, fm.id, "load").then((res) => {
          ctx.models.busyMessage = res.ok ? "" : `Warm failed: ${res.message}`
          void triggerTelemetryRefresh()
          notify(res.ok ? `${friendly} is live!` : `Could not warm ${friendly}: ${res.message}`)
        })
        return
      }
      if (preset?.radPath) {
        /* A model already configured in fleet.yaml must not be re-tuned — its tuned values
         * are the config. The correct move is pushing the yaml into the running server and
         * verifying the outcome; re-tuning is only for containers the fleet has never seen. */
        if (preset.inFleet) {
          reloadFleetAndWarm(preset)
          return
        }
        autotuneModelById(targetId)
        return
      }
      notify("Select any .rad model to wake or auto-tune.")
      return
    }

    if (ctx.telemetry.serverRunning) {
      const same =
        preset &&
        (ctx.telemetry.serverTarget === preset.id ||
          ctx.telemetry.loadedModelId === preset.modelId ||
          ctx.telemetry.serverTarget === preset.radPath)
      if (same) {
        /* Enter is never destructive: activating the already-running model opens chat.
         * Stopping the server lives behind the x two-step confirm, not the universal
         * activate key. */
        ctx.screen = "chat"
        notify(`Chatting with ${friendly} (already running)`)
        hooks?.redraw?.()
        return
      }
      /* Never auto-stop a server whose nature is unknown. When the API key is missing or
       * unauthorized, /admin/fleet is invisible and telemetry.fleet is null — but null means
       * "cannot see", not "single-model". Treating an unseen fleet as a single-model server
       * and stopping it to "switch" is exactly how a fleet dies from one click. A server is
       * identified when radtui started it (serverTarget) or its api answers what is loaded;
       * anything else is a guess, and a guess must never be destructive. */
      const serverUnidentified = !ctx.telemetry.serverTarget && !ctx.telemetry.loadedModelId
      if (serverUnidentified && !ctx.telemetry.apiReady) {
        notify(ctx.telemetry.authRequired
          ? "Refusing to stop an unidentified server: the API key is missing or unauthorized — fix it in Settings, then switch."
          : "Refusing to stop an unidentified server: its API is not answering — investigate before switching.")
        return
      }
      ctx.models.busyMessage = `Stopping current model before starting ${friendly}...`
      notify(`Switching to ${friendly}...`)
      stopRadianceServer(
        false,
        (line) => {
          ctx.models.busyMessage = line
          hooks?.redraw?.()
        },
        () => {
          launchTargetModel(targetId, friendly, canNativeAutoSwitch ? preset?.fleetId : undefined)
        },
      )
      return
    }
    launchTargetModel(targetId, friendly, canNativeAutoSwitch ? preset?.fleetId : undefined)
  }

  const rebindRunningServer = (targetMode: BindMode) => {
    const activePreset = ctx.models.presets.find(
      (p) =>
        p.id === ctx.telemetry.serverTarget ||
        p.modelId === ctx.telemetry.loadedModelId ||
        p.radPath === ctx.telemetry.serverTarget,
    )
    const target = ctx.telemetry.serverTarget || activePreset?.id || "qwen38"
    const friendly = activePreset?.friendlyName ?? target
    const displayHost = getDisplayHost(targetMode, ctx.telemetry)
    ctx.network.rebindMessage = `Restarting ${friendly} on ${displayHost}:${ctx.userConfig.port}...`
    notify(ctx.network.rebindMessage)
    stopRadianceServer(
      false,
      (line) => {
        ctx.network.rebindMessage = line
        hooks?.redraw?.()
      },
      () => {
        ctx.network.rebindMessage = `Starting ${friendly} on ${displayHost}:${ctx.userConfig.port}...`
        hooks?.redraw?.()
        startRadianceServer(
          target,
          ctx.userConfig,
          ctx.telemetry,
          (line) => {
            ctx.network.rebindMessage = line.replace(/\b0\.0\.0\.0\b/g, displayHost)
            hooks?.redraw?.()
          },
          (code) => {
            ctx.network.rebindMessage = ""
            if (code === 0) {
              notify(`${friendly} is now live on http://${displayHost}:${ctx.userConfig.port}/v1`)
            } else {
              ctx.network.rebindMessage = `Could not rebind (${code})`
              notify(ctx.network.rebindMessage)
            }
            void triggerTelemetryRefresh()
          },
        )
      },
    )
  }

  const stopActiveServer = (force: boolean) => {
    ctx.models.busyMessage = force ? "Force-stopping..." : "Stopping model..."
    notify(force ? "Force-stopping server..." : "Stopping model and freeing GPU memory...")
    stopRadianceServer(
      force,
      (line) => {
        ctx.models.busyMessage = line
        hooks?.redraw?.()
      },
      () => {
        ctx.models.busyMessage = ""
        notify("Stopped. GPU memory freed.")
        void triggerTelemetryRefresh()
      },
    )
  }

  const persistConfig = () => {
    if (!hooks?.headless) {
      saveUserConfig(ctx.userConfig)
    }
  }

  const applyBindModeChoice = (choice: BindMode) => {
    ctx.userConfig.bindMode = choice
    ctx.network.selectedChoice = choice
    persistConfig()
    const label =
      choice === "localhost" ? "This computer only" : choice === "tailnet" ? "Tailscale tailnet" : "Home LAN"
    if (!ctx.telemetry.serverRunning) {
      if (!hooks?.headless) refreshLibrary()
      ctx.models.filterActive = false
      ctx.models.returnToNetworkAfterStart = choice !== "localhost"
      ctx.screen = "models"
      const keylessHint = choice !== "localhost" && !ctx.userConfig.apiKey
        ? " — no API password set: anyone on the network can use it ([k] in Share adds one)"
        : ""
      notify(`${label} saved — press Enter on a model to start serving!${keylessHint}`)
      return
    }
    const desiredHost = resolveBindHost(choice, ctx.telemetry)
    const alreadyWildcard = ctx.telemetry.serverHost === "0.0.0.0" || ctx.telemetry.serverHost === "::"
    const displayHost = getDisplayHost(choice, ctx.telemetry)
    if (alreadyWildcard && (choice === "lan" || choice === "tailnet")) {
      notify(`Serving live on http://${displayHost}:${ctx.telemetry.serverPort}/v1`)
    } else if (desiredHost !== ctx.telemetry.serverHost) {
      rebindRunningServer(choice)
    } else {
      notify(`Serving live on http://${displayHost}:${ctx.telemetry.serverPort}/v1`)
    }
  }

  const cycleCtx = () => {
    const opts = [65536, 32768, 16384, null] as const
    const idx = opts.indexOf(ctx.userConfig.ctxOverride as (typeof opts)[number])
    ctx.userConfig.ctxOverride = opts[(idx + 1) % opts.length] ?? 65536
    persistConfig()
  }

  const cycleKv = () => {
    const opts = ["", "i8", "i4r", "bf16"] as const
    const idx = opts.indexOf(ctx.userConfig.kvOverride)
    ctx.userConfig.kvOverride = opts[(idx + 1) % opts.length] ?? ""
    persistConfig()
  }

  const cycleBind = () => {
    const order = ["localhost", "tailnet", "lan"] as const
    const next = order[(order.indexOf(ctx.userConfig.bindMode) + 1) % order.length]!
    ctx.userConfig.bindMode = next
    ctx.network.selectedChoice = next
    persistConfig()
    notify(`Network access: ${next}`)
  }

  const runLiveApiTest = () => {
    if (ctx.network.apiTestRunning) return
    ctx.network.apiTestRunning = true
    ctx.network.apiTestLine = "Testing /health, /v1/models & live reply..."
    ctx.settings.debugLine = "Testing /health, /v1/models & live reply..."
    notify("Testing Radiance API...")
    void testRadianceApi(ctx.userConfig, ctx.telemetry).then((res) => {
      ctx.network.apiTestRunning = false
      const line = res.ok
        ? `PASS (${res.modelId}) · TTFT ${Math.round(res.ttftMs)}ms · ${res.tokPerSec.toFixed(1)} tok/s · "${res.replyPreview}"`
        : `FAIL: ${res.error}`
      ctx.network.apiTestLine = line
      ctx.settings.debugLine = line
      notify(res.ok ? `API PASS · ${res.tokPerSec.toFixed(1)} tok/s` : `API FAIL: ${res.error}`)
    })
  }

  const copyRemoteOmh = () => {
    const { hermesCmd } = getRemoteCopyCommand(ctx.userConfig, ctx.telemetry)
    latestFrame?.copy(hermesCmd)
    notify("Copied remote OMH command to clipboard")
  }

  const toggleVisualCards = () => {
    ctx.userConfig.genUiEnabled = !ctx.userConfig.genUiEnabled
    persistConfig()
    notify(`Visual UI Cards: ${ctx.userConfig.genUiEnabled ? "ON" : "OFF"}`)
  }

  const changeTelemetryMode = () => {
    const mode = cycleTelemetryMode(ctx.userConfig)
    persistConfig()
    notify(
      mode === "passive"
        ? "Telemetry: passive — automatic HTTP probes off"
        : mode === "debug"
          ? "Telemetry: debug — fast authenticated probes"
          : "Telemetry: normal — 5s authenticated probes",
    )
  }

  const triggerSettingsRow = (id: string) => {
    if (!buildSettingsRows(ctx.userConfig, ctx.settings).some((row) => row.id === id)) {
      notify(`Unknown setting: ${id}`)
      return
    }
    ctx.settings.selectedId = id
    switch (id) {
      case "telemetry-mode":
        changeTelemetryMode()
        return
      case "visual-cards":
        toggleVisualCards()
        return
      case "agent-access": {
        const mode = cycleAgentAccess(ctx.userConfig)
        persistConfig()
        notify(`Agent socket: ${mode} — applies on next radtui launch`)
        return
      }
      case "bind-mode":
        switchWorkspaceTab("network")
        notify("Choose access in the Access tab — it applies rebinding safely")
        return
      case "api-key":
        switchWorkspaceTab("network")
        notify("API password controls live in the Access tab")
        return
      case "context":
        cycleCtx()
        notify(`Context window: ${ctx.userConfig.ctxOverride ?? "Preset default"}`)
        return
      case "kv-cache":
        cycleKv()
        notify(`KV cache mode: ${ctx.userConfig.kvOverride || "Preset default"}`)
        return
      case "auto-convert":
        ctx.userConfig.autoConvertDownloads = !ctx.userConfig.autoConvertDownloads
        ctx.download.autoConvert = ctx.userConfig.autoConvertDownloads
        rebuildDownloadPlan(ctx.download, ctx.userConfig)
        persistConfig()
        notify(`Auto-convert downloads: ${ctx.userConfig.autoConvertDownloads ? "ON" : "OFF"}`)
        return
      case "auto-tune":
        ctx.userConfig.autoTuneDownloads = !ctx.userConfig.autoTuneDownloads
        persistConfig()
        notify(`Auto-tune conversions: ${ctx.userConfig.autoTuneDownloads ? "ON" : "OFF"}`)
        return
      case "advanced":
        ctx.settings.advancedOpen = !ctx.settings.advancedOpen
        notify(`Advanced/debug settings: ${ctx.settings.advancedOpen ? "shown" : "hidden"}`)
        return
      case "debug-probe":
        runLiveApiTest()
        return
      case "memory-status": {
        /* Informational: there is nothing here to toggle -- memory is declared in fleet.yaml
         * and managed with scripts/rad-memory. The probe refreshes on the telemetry cadence. */
        const mem = ctx.telemetry.memory
        if (!mem || !mem.configured) {
          notify("Memory is not configured on this server -- fleet.yaml server.memory-url enables it")
        } else if (!mem.reachable) {
          notify("Memory sidecar unreachable -- serving without memory until it returns")
        } else {
          notify(`Memory archive: ${mem.entries} entries, ${mem.augments} augmentations so far`)
        }
        return
      }
    }
  }

  const isTypingInInput = (): boolean => {
    const tab = getActiveWorkspaceTab(ctx.screen)
    /* note: models.advancedOpen is deliberately absent — the launch-options dialog is a
     * cheat-sheet, not an input; its letters must reach the registry actions it documents */
    if (ctx.palette.open || ctx.helpOpen || ctx.confirmDialog) return true
    if (tab === "chat" && (ctx.telemetry.apiReady || ctx.chat.messages.length > 0)) return true
    if (tab === "models" && ctx.models.filterActive) return true
    if (tab === "network" && (ctx.network.vallumPeerInputOpen || ctx.network.editingField !== "none")) return true
    if (tab === "hub" && ctx.hub.mode === "fit" && ctx.hub.searchActive) return true
    if (tab === "hub" && ctx.hub.mode === "convert" && (ctx.convert.filterActive || ctx.convert.editingOutput)) return true
    if (tab === "hub" && ctx.hub.mode === "hf" && ctx.download.inputActive) return true
    return false
  }

  const runFitPreflight = () => {
    const { rows, targetCtx } = getHubFitRows(ctx.hub, {
      tel: ctx.telemetry,
      presets: ctx.models.presets,
      convertState: ctx.convert,
      scorecard: ctx.logs.scorecard,
    })
    const sel = rows.find((r) => r.id === ctx.hub.selectedId)
    if (sel?.convertSource && sel.compatible) {
      const recName =
        ctx.hub.recipeOverrideIndex > 0 && ctx.convert.recipes.length > 0
          ? ctx.convert.recipes[ctx.hub.recipeOverrideIndex % ctx.convert.recipes.length]?.name ?? sel.suggestedRecipe
          : sel.suggestedRecipe
      const rec = ctx.convert.recipes.find((r) => r.name === recName)
      ctx.hub.preflightStatus[sel.id] = { checking: true }
      notify(`Running preflight check for ${sel.name}...`)
      const prePromise =
        !process.env.RADTUI_NO_RADCORE && findRadcoreBin()
          ? runRadcorePreflight({
              sourcePath: sel.convertSource.path,
              recipePath: rec?.path ?? "",
              maxCtx: targetCtx,
              setFlags: rec?.requiredSetFlags,
              quantFlags: getEffectiveQuantFlags(sel.convertSource, rec?.name ?? "(pack-as-is)"),
            }).then((r) => r
              ? { ok: r.ok, estimatedSize: r.estimated_size, summary: r.summary, error: r.error }
              : runRadConvertPlanCheck({
                  sourcePath: sel.convertSource!.path,
                  outputPath: "/tmp/preflight.rad",
                  recipePath: rec?.path ?? "",
                  maxCtx: targetCtx,
                  setFlags: rec?.requiredSetFlags,
                  quantFlags: getEffectiveQuantFlags(sel.convertSource!, rec?.name ?? "(pack-as-is)"),
                }))
          : runRadConvertPlanCheck({
              sourcePath: sel.convertSource.path,
              outputPath: "/tmp/preflight.rad",
              recipePath: rec?.path ?? "",
              maxCtx: targetCtx,
              setFlags: rec?.requiredSetFlags,
              quantFlags: getEffectiveQuantFlags(sel.convertSource, rec?.name ?? "(pack-as-is)"),
            })
      void prePromise.then((res) => {
        ctx.hub.preflightStatus[sel.id] = { checking: false, ok: res.ok, summary: res.summary, error: res.error }
        hooks?.redraw?.()
      })
      return
    }
    notify("Preflight runs on local convertible HF/GGUF models.")
  }

  const currentScope = (): string => {
    const tab = getActiveWorkspaceTab(ctx.screen)
    if (tab === "hub") return `hub:${ctx.hub.mode}`
    if (tab === "network") return ctx.network.subview === "vallum" ? "network:vallum" : "network"
    return tab
  }

  /* Esc's layered close: innermost-first within the active tab. Returns true when something
   * actually closed. Crucially it never jumps tabs — losing your place because you pressed
   * Esc one time too many was one of the audited traps. */
  const closeInnermost = (tab: string): boolean => {
    if (tab === "models") {
      if (ctx.models.filterActive) { ctx.models.filterActive = false; return true }
      if (ctx.models.advancedOpen) { ctx.models.advancedOpen = false; return true }
      return false
    }
    if (tab === "hub") {
      if (ctx.hub.mode === "fit" && ctx.hub.searchActive) { ctx.hub.searchActive = false; return true }
      if (ctx.hub.mode === "hf") {
        if (ctx.download.inputActive) { ctx.download.inputActive = false; return true }
        if (ctx.download.step === 3 && ctx.download.running) {
          ctx.download.cancelFn?.()
          ctx.download.running = false
          ctx.download.statusLine = "Download cancelled"
          return true
        }
        if (ctx.download.step > 1) { ctx.download.step = (ctx.download.step - 1) as 1 | 2; return true }
      }
      if (ctx.hub.mode === "convert") {
        if (ctx.convert.filterActive) { ctx.convert.filterActive = false; return true }
        if (ctx.convert.editingOutput) { ctx.convert.editingOutput = false; return true }
        if (ctx.convert.step === 3 && ctx.convert.running) {
          ctx.convert.child?.kill("SIGTERM")
          ctx.convert.running = false
          ctx.convert.statusLine = "Conversion cancelled"
          return true
        }
        if (ctx.convert.step > 1) { ctx.convert.step = (ctx.convert.step - 1) as 1 | 2; return true }
      }
      return false
    }
    if (tab === "network") {
      if (ctx.network.editingField !== "none") { ctx.network.editingField = "none"; return true }
      if (ctx.network.subview === "vallum") { ctx.network.subview = "access"; return true }
      return false
    }
    if (tab === "settings") {
      if (ctx.settings.advancedOpen) { ctx.settings.advancedOpen = false; return true }
      return false
    }
    return false
  }

  /* The unified action registry: one table drives BOTH key dispatch and the footer help.
   * The footer cannot lie because it is rendered from the same entries that execute.
   * Letters are per-view slots documented truthfully; intent stays consistent app-wide:
   *   s = start/serve the thing this view is about · x = stop (two-step) · r = refresh
   *   f// = filter/search · Enter = activate/inspect only, never destructive · q/?/ctrl+k global */
  const registry = new ActionRegistry<RadTuiAppContext>().registerAll([
    /* global */
    { id: "help", keys: ["?"], scope: "global", label: "help", run: () => { ctx.helpOpen = true } },
    { id: "quit", keys: ["q"], scope: "global", label: "quit", run: () => hooks?.stop?.() },
    { id: "tab-models", keys: ["1", "ctrl+1"], scope: "global", label: "Models", run: () => switchWorkspaceTab("models") },
    { id: "tab-network", keys: ["2", "ctrl+2"], scope: "global", label: "Share", run: () => switchWorkspaceTab("network") },
    { id: "tab-chat", keys: ["3", "ctrl+3"], scope: "global", label: "Chat", run: () => switchWorkspaceTab("chat") },
    { id: "tab-hub", keys: ["4", "ctrl+4"], scope: "global", label: "Hub", run: () => switchWorkspaceTab("hub") },
    { id: "tab-logs", keys: ["5", "ctrl+5"], scope: "global", label: "Logs", run: () => switchWorkspaceTab("logs") },
    { id: "tab-settings", keys: ["6", "ctrl+6"], scope: "global", label: "Settings", run: () => switchWorkspaceTab("settings") },

    /* models */
    { id: "models-filter", keys: ["/"], scope: "models", label: "filter", footerPriority: 50, when: () => !ctx.models.filterActive, run: () => { ctx.models.filterActive = true } },
    { id: "models-rescan", keys: ["r"], scope: "models", label: "rescan", footerPriority: 20, run: () => {
      refreshLibrary()
      void triggerTelemetryRefresh()
      notify(`Rescanned PC & SSDs (${ctx.models.presets.length} entries)`)
    } },
    { id: "models-start", keys: ["s"], scope: "models", label: "start", footerPriority: 80, run: () => startModelById(ctx.models.selectedId) },
    { id: "models-autotune", keys: ["t"], scope: "models", label: "autotune", footerPriority: 30, run: () => autotuneModelById(ctx.models.selectedId) },
    { id: "models-adv", keys: ["a"], scope: "models", label: "options", footerPriority: 40, run: () => { ctx.models.advancedOpen = !ctx.models.advancedOpen } },
    { id: "models-bind", keys: ["b"], scope: "models", label: "bind", footerPriority: 10, run: () => cycleBind() },
    { id: "models-ctx", keys: ["c"], scope: "models", label: "ctx", footerPriority: 10, run: () => {
      cycleCtx()
      notify(`Context window: ${ctx.userConfig.ctxOverride ?? "Preset default"}`)
    } },
    { id: "models-kv", keys: ["k"], scope: "models", label: "kv", footerPriority: 10, run: () => {
      cycleKv()
      notify(`KV cache mode: ${ctx.userConfig.kvOverride || "Preset default"}`)
    } },
    { id: "models-unload", keys: ["u"], scope: "models", label: "unload", footerPriority: 15,
      when: () => Boolean(ctx.telemetry.fleet),
      run: () => unloadResidentFleetModel() },
    { id: "models-stop", keys: ["x"], scope: "models", label: "stop", footerPriority: 90,
      when: () => ctx.telemetry.serverRunning,
      danger: { confirm: "server stop: press x again to confirm (any other key cancels)" },
      run: () => stopActiveServer(false) },

    /* settings */
    { id: "settings-telemetry", keys: ["t"], scope: "settings", label: (c) => `telemetry: ${c.userConfig.telemetryMode}`, footerPriority: 80, run: () => changeTelemetryMode() },
    { id: "settings-advanced", keys: ["a"], scope: "settings", label: (c) => c.settings.advancedOpen ? "hide debug" : "advanced", footerPriority: 60, run: () => triggerSettingsRow("advanced") },
    { id: "settings-debug", keys: ["d"], scope: "settings", label: "debug probe", footerPriority: 50,
      when: () => ctx.settings.advancedOpen,
      run: () => triggerSettingsRow("debug-probe") },

    /* chat */
    { id: "chat-start", keys: ["s"], scope: "chat", label: "start qwen38",
      when: () => !ctx.telemetry.apiReady && ctx.chat.messages.length === 0,
      run: () => startModelById("qwen38") },
    /* ctrl+r, not e: in the chat tab the input is nearly always focused, so a bare
     * letter is text — it can never fire. ctrl+letter falls through the input's
     * readline editing (ctrl+a/e/u/k/w/d are editing; r is free) into the registry */
    { id: "chat-effort", keys: ["ctrl+r"], scope: "chat", label: (c) => `effort: ${c.chat.reasoningEffort || "auto"}`,
      when: () => ctx.telemetry.apiReady,
      footerPriority: 25,
      run: () => {
        const order = ["", "low", "medium", "high"] as const
        const nextEffort = order[(order.indexOf(ctx.chat.reasoningEffort as never) + 1) % order.length]!
        ctx.chat.reasoningEffort = nextEffort
        notify(`Reasoning effort: ${nextEffort || "model default"}`)
      } },
    { id: "chat-cards", keys: ["ctrl+g"], scope: "chat", label: "visual cards", run: () => toggleVisualCards() },
    { id: "chat-abort", keys: ["ctrl+x"], scope: "chat", label: "abort stream",
      when: () => ctx.chat.streaming,
      run: () => ctx.chat.abortCtrl?.abort() },

    /* network: access subview */
    { id: "net-key", keys: ["k"], scope: "network", label: "API password", run: () => {
      const newKey = toggleRandomApiKey(ctx.userConfig)
      persistConfig()
      notify(newKey ? "Generated API password" : "Cleared API password")
    } },
    { id: "net-copy", keys: ["y"], scope: "network", label: "copy OMH cmd", run: () => copyRemoteOmh() },
    { id: "net-vallum", keys: ["v"], scope: "network", label: "vallum PQC", run: () => { ctx.network.subview = "vallum" } },
    { id: "net-test", keys: ["t"], scope: "network", label: "test API", run: () => runLiveApiTest() },

    /* network: vallum subview */
    { id: "vallum-back", keys: ["v"], scope: "network:vallum", label: "back", run: () => { ctx.network.subview = "access" } },
    { id: "vallum-serve", keys: ["s"], scope: "network:vallum", label: "start/stop PQC",
      when: () => ctx.network.editingField === "none",
      run: () => {
        void toggleVallumTunnelServer(ctx.network, ctx.userConfig, ctx.telemetry).then(() => {
          void triggerTelemetryRefresh()
          hooks?.redraw?.()
        })
      } },
    { id: "vallum-copy", keys: ["y"], scope: "network:vallum", label: "copy cmd", run: () => {
      const { fullText } = getVallumCopyCommand(ctx.userConfig, ctx.telemetry)
      latestFrame?.copy(fullText)
      notify("Copied Vallum connect & OMH command (full pin) to clipboard")
    } },
    { id: "vallum-peer", keys: ["p"], scope: "network:vallum", label: "peer pin",
      when: () => ctx.network.editingField === "none",
      run: () => {
        ctx.network.vallumPeerInputOpen = true
        ctx.network.vallumPeerInput = ""
      } },
    { id: "vallum-mode", keys: ["m"], scope: "network:vallum", label: "mode",
      when: () => ctx.network.editingField === "none",
      run: () => {
        const vm = cycleVallumMode(ctx.userConfig)
        persistConfig()
        notify(`Vallum mode: ${vm}`)
      } },
    { id: "vallum-edit-rendezvous", keys: ["e"], scope: "network:vallum", label: "rendezvous",
      when: () => ctx.network.editingField === "none",
      run: () => { ctx.network.editingField = "rendezvous" } },
    { id: "vallum-edit-phrase", keys: ["w"], scope: "network:vallum", label: "phrase",
      when: () => ctx.network.editingField === "none",
      run: () => { ctx.network.editingField = "phrase" } },
    { id: "vallum-pair", keys: ["r"], scope: "network:vallum", label: "pair device",
      when: () => ctx.network.editingField === "none",
      run: () => launchVallumPairing(ctx.network, ctx.userConfig, ctx.telemetry, () => hooks?.redraw?.()) },

    /* hub: mode cycle (all hub modes) */
    { id: "hub-mode", keys: ["m"], scope: ["hub:fit", "hub:convert", "hub:hf"], label: "wizard mode", run: () => {
      const order = ["fit", "convert", "hf"] as const
      setHubMode(order[(order.indexOf(ctx.hub.mode) + 1) % order.length]!)
    } },

    /* hub:fit */
    { id: "fit-search", keys: ["/"], scope: "hub:fit", label: "search",
      when: () => !ctx.hub.searchActive, run: () => { ctx.hub.searchActive = true } },
    { id: "fit-filter", keys: ["f"], scope: "hub:fit", label: "fit filter",
      when: () => !ctx.hub.searchActive,
      run: () => notify(`Fit filter: ${cycleFitFilter(ctx.hub)}`) },
    { id: "fit-sort", keys: ["o"], scope: "hub:fit", label: "sort order",
      when: () => !ctx.hub.searchActive,
      run: () => notify(`Sort by: ${cycleSortMode(ctx.hub)}`) },
    { id: "fit-source", keys: ["c"], scope: "hub:fit", label: "source filter",
      when: () => !ctx.hub.searchActive,
      run: () => notify(`Source filter: ${cycleCategoryFilter(ctx.hub)}`) },
    { id: "fit-incompat", keys: ["u"], scope: "hub:fit", label: "unsupported",
      when: () => !ctx.hub.searchActive,
      run: () => {
        ctx.hub.showIncompatible = !ctx.hub.showIncompatible
        notify(ctx.hub.showIncompatible ? "Showing incompatible checkpoints" : "Hiding incompatible checkpoints")
      } },
    { id: "fit-ctx", keys: ["x"], scope: "hub:fit", label: "target ctx",
      when: () => !ctx.hub.searchActive,
      run: () => {
        ctx.hub.ctxIndex = (ctx.hub.ctxIndex + 1) % ctx.hub.ctxOptions.length
        notify(`Target context for scoring: ${Math.round((ctx.hub.ctxOptions[ctx.hub.ctxIndex] ?? 65536) / 1024)}K`)
      } },
    { id: "fit-tunemode", keys: ["a"], scope: "hub:fit", label: "tuned/raw",
      when: () => !ctx.hub.searchActive,
      run: () => {
        ctx.hub.tunedMode = !ctx.hub.tunedMode
        notify(ctx.hub.tunedMode ? "Scoring: Auto-Tuned (rad-autotune + kernels)" : "Scoring: Untuned Raw")
      } },
    { id: "fit-autotune", keys: ["t"], scope: "hub:fit", label: "autotune",
      when: () => !ctx.hub.searchActive,
      run: () => {
        const { rows } = getHubFitRows(ctx.hub, {
          tel: ctx.telemetry, presets: ctx.models.presets, convertState: ctx.convert, scorecard: ctx.logs.scorecard,
        })
        const sel = rows.find((r) => r.id === ctx.hub.selectedId)
        if (sel?.installed && sel.presetId) {
          autotuneModelById(sel.presetId)
        } else {
          notify("Download or install the .rad first, or run Step 3 convert -> autotune")
        }
      } },
    { id: "fit-rescan", keys: ["r"], scope: "hub:fit", label: "rescan",
      when: () => !ctx.hub.searchActive,
      run: () => {
        refreshLibrary()
        notify(`Rescanned local drives (${ctx.convert.sources.length} convertible sources)`)
      } },
    { id: "fit-recipe", keys: ["e"], scope: "hub:fit", label: "recipe preview",
      when: () => !ctx.hub.searchActive && ctx.convert.recipes.length > 0,
      run: () => {
        ctx.hub.recipeOverrideIndex = (ctx.hub.recipeOverrideIndex + 1) % ctx.convert.recipes.length
        notify(`Recipe preview: ${ctx.convert.recipes[ctx.hub.recipeOverrideIndex]?.name ?? "(auto)"}`)
      } },
    { id: "fit-preflight", keys: ["p"], scope: "hub:fit", label: "preflight",
      when: () => !ctx.hub.searchActive,
      run: () => runFitPreflight() },

    /* hub:convert */
    { id: "convert-filter", keys: ["/"], scope: "hub:convert", label: "filter",
      when: () => ctx.convert.step === 1 && !ctx.convert.filterActive,
      run: () => { ctx.convert.filterActive = true } },
    { id: "convert-incompat", keys: ["u"], scope: "hub:convert", label: "unsupported",
      when: () => ctx.convert.step === 1,
      run: () => {
        ctx.convert.showIncompatible = !ctx.convert.showIncompatible
        notify(ctx.convert.showIncompatible ? "Showing incompatible sources too" : "Hiding incompatible sources")
      } },
    { id: "convert-allrecipes", keys: ["a"], scope: "hub:convert", label: "all recipes",
      when: () => ctx.convert.step === 2,
      run: () => {
        ctx.convert.showAllRecipes = !ctx.convert.showAllRecipes
        notify(ctx.convert.showAllRecipes ? "Showing all recipes" : "Showing compatible recipes only")
      } },
    { id: "convert-ctx", keys: ["c"], scope: "hub:convert", label: "context",
      when: () => ctx.convert.step === 3 && !ctx.convert.editingOutput,
      run: () => {
        ctx.convert.ctxIndex = (ctx.convert.ctxIndex + 1) % ctx.convert.ctxOptions.length
        if (!hooks?.headless) runConvertPreflight(ctx.convert, () => hooks?.redraw?.())
        notify(`Target context: ${Math.round((ctx.convert.ctxOptions[ctx.convert.ctxIndex] ?? 65536) / 1024)}K`)
      } },
    { id: "convert-output", keys: ["o"], scope: "hub:convert", label: "output path",
      when: () => ctx.convert.step === 3 && !ctx.convert.editingOutput,
      run: () => { ctx.convert.editingOutput = true } },
    { id: "convert-start", keys: ["enter"], scope: "hub:convert", label: "start conversion",
      when: () => ctx.convert.step === 3 && !ctx.convert.running && !ctx.convert.editingOutput,
      run: () => {
        startConversion(
          ctx.convert,
          () => hooks?.redraw?.(),
          (outRad) => {
            refreshLibrary()
            void triggerTelemetryRefresh()
            notify(`Converted & added: ${outRad}`)
          },
        )
      } },

    /* hub:hf */
    { id: "hf-search", keys: ["/", "i"], scope: "hub:hf", label: "search input",
      when: () => ctx.download.step === 1 && !ctx.download.inputActive,
      run: () => { ctx.download.inputActive = true } },
    { id: "hf-feed", keys: ["f"], scope: "hub:hf", label: "feed tab",
      when: () => ctx.download.step === 1 && !ctx.download.inputActive,
      run: () => {
        const order = ["radiance", "gguf", "trending"] as const
        const nextFeed = order[(order.indexOf(ctx.download.feedTab) + 1) % order.length]!
        void loadDynamicFeed(ctx.download, nextFeed, () => hooks?.redraw?.())
      } },
    { id: "hf-refresh", keys: ["r"], scope: "hub:hf", label: "refresh feed",
      when: () => ctx.download.step === 1 && !ctx.download.inputActive,
      run: () => void loadDynamicFeed(ctx.download, ctx.download.feedTab, () => hooks?.redraw?.()) },
    { id: "hf-autoconvert", keys: ["a"], scope: "hub:hf", label: "auto-convert",
      when: () => ctx.download.step === 2 && !ctx.download.running && Boolean(ctx.download.inspection?.needsConvert),
      run: () => {
        ctx.download.autoConvert = !ctx.download.autoConvert
        rebuildDownloadPlan(ctx.download, ctx.userConfig)
        notify(`Auto-convert to .rad: ${ctx.download.autoConvert ? "ON" : "OFF"}`)
      } },
    { id: "hf-recipe", keys: ["e"], scope: "hub:hf", label: "recipe",
      when: () => ctx.download.step === 2 && !ctx.download.running && ctx.download.recipeChoices.length > 0,
      run: () => {
        ctx.download.recipeIndex = (ctx.download.recipeIndex + 1) % ctx.download.recipeChoices.length
        rebuildDownloadPlan(ctx.download, ctx.userConfig)
        notify(`Recipe: ${ctx.download.plan?.recipeName}`)
      } },
    { id: "hf-ctx", keys: ["c"], scope: "hub:hf", label: "context",
      when: () => ctx.download.step === 2 && !ctx.download.running,
      run: () => {
        ctx.download.ctxIndex = (ctx.download.ctxIndex + 1) % ctx.download.ctxOptions.length
        rebuildDownloadPlan(ctx.download, ctx.userConfig)
        notify(`Context: ${Math.round((ctx.download.plan?.maxCtx ?? 65536) / 1024)}K`)
      } },
    { id: "hf-download", keys: ["d", "enter"], scope: "hub:hf", label: "download",
      when: () => ctx.download.step === 2 && !ctx.download.running && Boolean(ctx.download.plan),
      run: () => startDownloadAndRefresh() },

    /* logs */
    { id: "logs-refresh", keys: ["r"], scope: "logs", label: "refresh", run: () => {
      refreshLogsState(ctx.logs)
      ctx.logs.scorecard = loadBenchScorecard()
      notify("Refreshed scorecard and logs")
    } },
    { id: "logs-filter", keys: ["f"], scope: "logs", label: "filter logs", run: () => {
      const order = ["all", "errors", "requests"] as const
      ctx.logs.logFilter = order[(order.indexOf(ctx.logs.logFilter) + 1) % order.length]!
      notify(`Log filter: ${ctx.logs.logFilter}`)
    } },
  ])

  const runRegistryAction = (id: string): boolean => {
    const result = registry.runAction(id, ctx)
    if (result.confirmPrompt) notify(result.confirmPrompt)
    return result.handled
  }

  const handleGenUiAction = (action: RenderedAction): void => {
    const params = action.params ?? {}
    switch (action.action) {
      case "start_preset": {
        const preset = String(params.preset ?? "qwen38")
        startModelById(preset)
        return
      }
      case "stop_server": {
        ctx.confirmDialog = {
          title: "Stop Empyrean Server",
          message: "Stop the running server and free VRAM? In-flight sessions drop.",
          onConfirm: () => stopActiveServer(Boolean(params.force)),
        }
        return
      }
      case "switch_tab": {
        const tab = String(params.tab ?? "")
        if (tab === "launch") switchWorkspaceTab("models")
        else if (tab === "chat") switchWorkspaceTab("chat")
        else if (tab === "convert") switchWorkspaceTab("hub", "convert")
        else if (tab === "network") switchWorkspaceTab("network")
        else if (tab === "logs") switchWorkspaceTab("logs")
        else if (tab === "settings") switchWorkspaceTab("settings")
        else notify(`Unknown UI card tab: ${tab}`)
        return
      }
      case "prefill_convert": {
        ctx.hub.mode = "convert"
        ctx.convert.step = 1
        const query = String(params.query ?? "")
        if (query) {
          ctx.convert.filterQuery = query
          ctx.convert.filterActive = true
        }
        switchWorkspaceTab("hub", "convert")
        return
      }
      case "apply_network_mode": {
        const mode = String(params.mode ?? "")
        if (mode === "localhost" || mode === "tailnet" || mode === "lan") {
          applyBindModeChoice(mode)
        } else {
          notify(`Unknown network mode in UI card: ${mode}`)
        }
        return
      }
      case "run_health_check": {
        notify("Refreshing live GPU/API/network health...")
        void triggerTelemetryRefresh()
        return
      }
      default:
        notify(`Unknown UI card action: ${action.action}`)
    }
  }

  const buildPaletteActions = (): PaletteAction[] => [
    { id: "tab-models", category: "Tab", label: "Models", shortcut: "1", run: () => switchWorkspaceTab("models") },
    { id: "tab-network", category: "Tab", label: "Access & Tunnel", shortcut: "2", run: () => switchWorkspaceTab("network") },
    { id: "tab-chat", category: "Tab", label: "Chat Playground", shortcut: "3", run: () => switchWorkspaceTab("chat") },
    { id: "tab-hub", category: "Tab", label: "Library & Convert (.rad / HF)", shortcut: "4", run: () => switchWorkspaceTab("hub") },
    { id: "tab-logs", category: "Tab", label: "Monitor & Logs", shortcut: "5", run: () => switchWorkspaceTab("logs") },
    { id: "tab-settings", category: "Tab", label: "Settings", shortcut: "6", run: () => switchWorkspaceTab("settings") },
    /* serve entries are generated from the discovered library in fleet-priority order —
     * the palette reflects the user's real models exactly like the hub does, instead of
     * naming a hardcoded few */
    ...ctx.models.presets.slice(0, 6).map((p) => ({
      id: `start-${p.id}`,
      category: "Serve",
      label: `Start ${p.friendlyName}${p.inFleet ? " (auto-switch)" : ""}`,
      run: () => startModelById(p.id),
    })),
    { id: "unload-vram", category: "Serve", label: "Unload Active Model to 0 GB Standby",
      danger: "Unload the resident model to 0 GB standby? In-flight sessions drop.",
      run: () => unloadResidentFleetModel() },
    { id: "stop-server", category: "Serve", label: "Stop Background Server (Free VRAM)",
      danger: "Stop the running server and free VRAM? In-flight sessions drop.",
      run: () => stopActiveServer(false) },
    { id: "bind-lan", category: "Share", label: "Set Network Access: Home LAN", run: () => applyBindModeChoice("lan") },
    { id: "bind-tailnet", category: "Share", label: "Set Network Access: Tailscale Tailnet", run: () => applyBindModeChoice("tailnet") },
    { id: "bind-local", category: "Share", label: "Set Network Access: This Computer Only", run: () => applyBindModeChoice("localhost") },
    {
      id: "vallum-toggle",
      category: "Vallum",
      label: ctx.telemetry.tunnelRunning ? "Stop Vallum PQC Tunnel (0x0007)" : "Start Vallum PQC Tunnel Server (0x0007)",
      run: () => {
        ctx.screen = "network"
        ctx.network.subview = "vallum"
        void toggleVallumTunnelServer(ctx.network, ctx.userConfig, ctx.telemetry).then(() => hooks?.redraw?.())
      },
    },
    { id: "copy-omh", category: "Action", label: "Copy Remote OMH Command", run: () => copyRemoteOmh() },
    { id: "test-api", category: "Action", label: "Test Live Radiance API", run: () => { switchWorkspaceTab("network"); runLiveApiTest() } },
    {
      id: "rescan",
      category: "Action",
      label: "Rescan PC & Mounted SSDs",
      run: () => {
        refreshLibrary()
        void triggerTelemetryRefresh()
        notify(`Rescanned PC & SSDs (${ctx.models.presets.length} entries)`)
      },
    },
    { id: "open-help", category: "Help", label: "Open Keymap & Quick Guide", shortcut: "?", run: () => { ctx.helpOpen = true } },
  ]

  const view = (frame: Frame) => {
    latestFrame = frame
    const activeTab = getActiveWorkspaceTab(ctx.screen)
    const [topRect, tabsRect, ruleRect, bodyRect, footerRect] = split(frame.rect, "rows", [1, 1, 1, -1, 1])

    if (topRect) {
      const leftBrand = "  Empyrean"
      text(frame, topRect.x, topRect.y, leftBrand, frame.theme.primary)

      const activePreset = ctx.models.presets.find(
        (p) =>
          p.id === ctx.telemetry.serverTarget ||
          p.modelId === ctx.telemetry.loadedModelId ||
          p.radPath === ctx.telemetry.serverTarget,
      )
      const activeName = activePreset?.friendlyName || ctx.telemetry.loadedModelId || ctx.telemetry.serverTarget
      const statusStr = ctx.telemetry.apiReady
        ? `● Running: ${activeName}`
        : ctx.telemetry.authRequired
          ? "◐ Server up — API key needed"
          : ctx.telemetry.serverRunning
            ? `◐ Starting: ${activeName}`
            : "○ Stopped"
      const statusStyle = ctx.telemetry.apiReady
        ? frame.theme.success
        : ctx.telemetry.authRequired
          ? frame.theme.destructive
          : ctx.telemetry.serverRunning
            ? frame.theme.warning
            : frame.theme.muted
      text(frame, topRect.x + leftBrand.length + 2, topRect.y, statusStr, statusStyle)

      const usedGB = (ctx.telemetry.vramUsedBytes / 1024 ** 3).toFixed(1)
      const totalGB = (ctx.telemetry.vramTotalBytes / 1024 ** 3).toFixed(1)
      const pqcBadge = ctx.telemetry.tunnelRunning ? "PQC:ON · " : ""
      const busyBadge =
        ctx.telemetry.gpuBusyPercent !== undefined && ctx.telemetry.gpuBusyPercent !== null
          ? `GPU ${ctx.telemetry.gpuBusyPercent}% · `
          : ""
      const tempBadge =
        ctx.telemetry.gpuTempC !== undefined && ctx.telemetry.gpuTempC !== null
          ? `${ctx.telemetry.gpuTempC.toFixed(0)}C · `
          : ""
      const bindTag =
        ctx.userConfig.bindMode === "tailnet"
          ? `TAILNET ${ctx.telemetry.tailscaleIp || getDisplayHost("tailnet", ctx.telemetry)}:${ctx.userConfig.port}`
          : ctx.userConfig.bindMode === "localhost"
            ? `LOCAL 127.0.0.1:${ctx.userConfig.port}`
            : `LAN ${ctx.telemetry.lanIp}:${ctx.userConfig.port}`
      const rightSummary = `${pqcBadge}${bindTag} · ${busyBadge}${tempBadge}VRAM ${usedGB}/${totalGB} GB  `
      if (topRect.columns > rightSummary.length + 28) {
        text(frame, topRect.x + topRect.columns - rightSummary.length, topRect.y, rightSummary, frame.theme.muted)
      }
    }

    if (ruleRect) {
      text(frame, ruleRect.x + 1, ruleRect.y, "─".repeat(Math.max(1, ruleRect.columns - 2)), frame.theme.muted)
    }

    // Draw body before Tabs.List so primary tab content (Listbox/Textarea/Table) holds initial keyboard focus.
    if (bodyRect) {
      switch (activeTab) {
        case "models":
          renderModelsView(
            frame,
            bodyRect,
            ctx.models,
            ctx.telemetry,
            ctx.userConfig,
            (id) => (ctx.models.selectedId = id),
            (id) => startModelById(id),
            {
              onCycleBind: cycleBind,
              onCycleCtx: () => {
                cycleCtx()
                notify(`Context window: ${ctx.userConfig.ctxOverride ?? "Preset default"}`)
              },
              onCycleKv: () => {
                cycleKv()
                notify(`KV cache mode: ${ctx.userConfig.kvOverride || "Preset default"}`)
              },
              onAutotune: () => autotuneModelById(ctx.models.selectedId),
              onRescan: () => {
                refreshLibrary()
                void triggerTelemetryRefresh()
                notify(`Rescanned PC & SSDs (${ctx.models.presets.length} entries)`)
              },
              onUnload: unloadResidentFleetModel,
              onStop: () => stopActiveServer(false),
              onDialogKey: (key) => {
                const r = registry.dispatch(key as never, currentScope(), ctx)
                if (r.confirmPrompt) notify(r.confirmPrompt)
                return r.handled
              },
              onAction: runRegistryAction,
            },
          )
          break
        case "network":
          renderNetworkView(
            frame,
            bodyRect,
            ctx.network,
            ctx.telemetry,
            ctx.userConfig,
            (choice) => {
              if (choice === "vallum") {
                ctx.network.subview = "vallum"
                return
              }
              if (choice === "localhost" || choice === "tailnet" || choice === "lan") {
                applyBindModeChoice(choice)
              }
            },
            () => persistConfig(),
            { onAction: runRegistryAction },
          )
          break
        case "chat":
          renderChatView(frame, bodyRect, ctx.chat, ctx.telemetry, ctx.userConfig, () => hooks?.redraw?.(), {
            onAction: handleGenUiAction,
            onToggleVisualCards: () => runRegistryAction("chat-cards"),
          })
          break
        case "hub":
          renderHubView(
            frame,
            bodyRect,
            ctx.hub,
            ctx.convert,
            ctx.download,
            ctx.userConfig,
            ctx.telemetry,
            ctx.models.presets,
            ctx.logs.scorecard,
            {
              onSelectConvertSource: (srcId) => syncSelectedConvertSource(ctx.convert, srcId),
              onSelectConvertRecipe: (recName) => {
                ctx.convert.selectedRecipeName = recName
                ctx.convert.planResult = null
              },
              onEnterConvertStep3: () => {
                if (!hooks?.headless) runConvertPreflight(ctx.convert, () => hooks?.redraw?.())
              },
              onIncompatibleBlocked: (reason) => notify(`Cannot convert: ${reason}`),
              onInspectHfRepo: (repoId) => {
                void inspectSelectedRepo(ctx.download, repoId, ctx.userConfig, () => hooks?.redraw?.())
              },
              onStartHfDownload: startDownloadAndRefresh,
              onTriggerFitEntry: (entry) => {
                if (entry.installed && entry.presetId) {
                  ctx.models.selectedId = entry.presetId
                  ctx.screen = "models"
                  notify(`${entry.name} ready on Models tab — press Enter to start`)
                  return
                }
                if ((entry.sourceKind === "rad-hf" || entry.sourceKind === "hf-live") && entry.repoId) {
                  ctx.hub.mode = "hf"
                  ctx.download.step = 2
                  if (!hooks?.headless) {
                    void inspectSelectedRepo(ctx.download, entry.repoId, ctx.userConfig, () => hooks?.redraw?.())
                  }
                  notify(`Inspecting ${entry.repoId}...`)
                  return
                }
                if (entry.convertSource && entry.compatible) {
                  syncSelectedConvertSource(ctx.convert, entry.convertSource.id)
                  if (ctx.hub.recipeOverrideIndex > 0 && ctx.convert.recipes.length > 0) {
                    ctx.convert.selectedRecipeName =
                      ctx.convert.recipes[ctx.hub.recipeOverrideIndex % ctx.convert.recipes.length]?.name ??
                      ctx.convert.selectedRecipeName
                  }
                  ctx.convert.ctxIndex = ctx.hub.ctxIndex % ctx.convert.ctxOptions.length
                  ctx.convert.step = 3
                  ctx.hub.mode = "convert"
                  if (!hooks?.headless) runConvertPreflight(ctx.convert, () => hooks?.redraw?.())
                  notify(`Review rad-convert plan for ${entry.name} -> Enter starts conversion`)
                  return
                }
                notify(entry.incompatibleReason || "Unsupported model format")
              },
              onSearchHfQuery: (query) => {
                if (hooks?.headless) return
                ctx.hub.searchingHf = true
                notify(`Searching Hugging Face for "${query}"...`)
                void searchHfModels(query, 12)
                  .then((hits) => {
                    ctx.hub.liveHfHits = hits
                    ctx.hub.searchingHf = false
                    notify(`Scored ${hits.length} Hugging Face repo(s) for "${query}"`)
                  })
                  .catch(() => {
                    ctx.hub.searchingHf = false
                    notify("Hugging Face search failed — showing local/curated catalog")
                  })
              },
              onRedraw: () => hooks?.redraw?.(),
              onSetHubMode: setHubMode,
              onCancelConversion: () => {
                if (!ctx.convert.running) return
                ctx.convert.child?.kill("SIGTERM")
                ctx.convert.running = false
                ctx.convert.statusLine = "Conversion cancelled"
              },
              onSetHfFeedTab: (tab) => {
                if (hooks?.headless) {
                  ctx.download.feedTab = tab
                  ctx.download.searchHits = []
                  notify(`Hugging Face feed: ${tab}`)
                } else {
                  void loadDynamicFeed(ctx.download, tab, () => hooks?.redraw?.())
                }
              },
              onAction: runRegistryAction,
            },
          )
          break
        case "logs":
          renderLogsBenchView(frame, bodyRect, ctx.logs, ctx.telemetry, { onAction: runRegistryAction })
          break
        case "settings":
          renderSettingsView(frame, bodyRect, ctx.settings, ctx.userConfig, ctx.telemetry, triggerSettingsRow)
          break
      }
    }

    if (tabsRect) {
      Tabs.Root(
        frame,
        {
          id: "workspace-tabs",
          label: "Workspace",
          focusable: false,
          items: frame.rect.columns < 96 ? COMPACT_WORKSPACE_TABS : WORKSPACE_TABS,
          value: activeTab,
          onValueChange: (val) => {
            if (val === "models" || val === "network" || val === "chat" || val === "hub" || val === "logs" || val === "settings") {
              switchWorkspaceTab(val)
            }
          },
        },
        (root) => Tabs.List(root, { ...tabsRect, x: tabsRect.x + 1, columns: Math.max(10, tabsRect.columns - 2) }),
      )
    }

    if (footerRect) {
      const activeToast = ctx.toast && Date.now() - ctx.toastAt < 6500 ? ctx.toast : ""
      const armedConfirm = registry.pendingConfirm(ctx)
      if (armedConfirm) {
        /* An armed danger confirm outranks the toast: the toast is what armed it, and
         * rendering the toast instead would hide the only control a mouse user can
         * complete the action with. Confirm and cancel are both real buttons — cancel
         * must be clickable because "any other key cancels" is keyboard-only. */
        const pendingActionId = registry.pendingActionId()
        const cancelLabel = "esc cancel"
        const cancelWidth = cancelLabel.length
        const confirmLabel = armedConfirm
        const confirmWidth = Math.min(confirmLabel.length, Math.max(10, footerRect.columns - cancelWidth - 10))
        let cx = footerRect.x + 2
        if (pendingActionId) {
          renderSemanticButton(
            frame,
            { x: cx, y: footerRect.y, columns: confirmWidth, rows: 1 },
            {
              id: "footer-danger-confirm",
              label: truncate(confirmLabel, confirmWidth),
              compact: true,
              style: frame.theme.destructive,
              onPress: () => {
                /* Ignore clicks arriving within one double-click interval of the arm:
                 * a double-click on the original footer button is ONE gesture, and its
                 * second half must not count as deliberate confirmation. Keyboard x-x is
                 * two distinct keystrokes and keeps its own semantics. */
                const armedAt = registry.pendingArmedAt()
                if (armedAt !== null && Date.now() - armedAt < 600) return
                runRegistryAction(pendingActionId)
              },
            },
          )
        } else {
          text(frame, cx, footerRect.y, truncate(confirmLabel, confirmWidth), frame.theme.destructive)
        }
        cx += confirmWidth + 2
        renderSemanticButton(
          frame,
          { x: cx, y: footerRect.y, columns: cancelWidth, rows: 1 },
          {
            id: "footer-danger-cancel",
            label: cancelLabel,
            compact: true,
            style: frame.theme.muted,
            onPress: () => {
              registry.cancelPending()
              notify("cancelled")
            },
          },
        )
      } else if (activeToast) {
        text(frame, footerRect.x + 2, footerRect.y, truncate(activeToast, footerRect.columns - 4), frame.theme.warning)
      } else {
        /* composition: the scope's own actions come from the registry (the truthful part),
         * the framework globals compress to fixed short hints. Every actionable entry is
         * a real semantic Button: clicking it invokes the same registry action as its key.
         * Truth costs width: low-priority entries drop out first, and a +N marker says how
         * many more keys the command palette lists — truncation never hides the primaries. */
        const scopedItems = registry
          .footer(currentScope(), ctx)
          .filter((f) => !f.id.startsWith("tab-") && f.id !== "help" && f.id !== "quit")
        const footerWidth = Math.max(8, footerRect.columns - 4)
        type FooterEntry = {
          id: string
          action: string
          keys: [string]
          description: string
          priority: number
          danger?: boolean
          run?: () => void
        }
        const fixedHead: FooterEntry = {
          id: "footer-commands",
          action: "commands",
          keys: ["ctrl+k"],
          description: "commands",
          priority: 100,
          run: () => {
            ctx.helpOpen = false
            ctx.palette.open = !ctx.palette.open
            if (ctx.palette.open) {
              ctx.palette.query = ""
              ctx.palette.selectedIndex = 0
            }
          },
        }
        const fixedTail: FooterEntry[] = [
          { id: "footer-tabs", action: "tabs", keys: ["1-6"], description: "tabs", priority: 45 },
          { id: "help", action: "help", keys: ["?"], description: "help", priority: 45, run: () => runRegistryAction("help") },
          { id: "quit", action: "quit", keys: ["q"], description: "quit", priority: 45, run: () => runRegistryAction("quit") },
        ]
        const measure = (e: FooterEntry) => e.keys[0]!.length + 1 + e.description.length
        const composeFooter = (): FooterEntry[] => {
          const scoped: FooterEntry[] = scopedItems
            .map((f) => ({
              id: f.id,
              action: f.label,
              keys: [f.key] as [string],
              description: f.label,
              priority: f.priority,
              danger: f.danger,
              run: () => runRegistryAction(f.id),
            }))
            .sort((a, b) => b.priority - a.priority)
          const tailWidth = fixedTail.reduce((n, e) => n + measure(e) + 3, 0)
          const headWidth = measure(fixedHead) + 3
          const budget = footerWidth - headWidth - tailWidth
          const kept: FooterEntry[] = []
          let used = 0
          let dropped = 0
          for (const e of scoped) {
            const w = measure(e) + 3
            if (used + w <= budget) {
              kept.push(e)
              used += w
            } else {
              dropped++
            }
          }
          const entries = [fixedHead, ...kept, ...fixedTail]
          if (dropped > 0) entries.push({ id: "footer-more", action: "more", keys: [`+${dropped}`], description: "more", priority: 0 })
          return entries
        }
        let x = footerRect.x + 2
        const endX = footerRect.x + 2 + footerWidth
        for (const entry of composeFooter()) {
          const label = `${entry.keys[0]} ${entry.description}`
          const width = measure(entry)
          if (x + width > endX) break
          if (entry.run) {
            renderSemanticButton(
              frame,
              { x, y: footerRect.y, columns: width, rows: 1 },
              {
                id: `footer-${entry.id}`,
                label,
                compact: true,
                style: entry.danger ? frame.theme.destructive : frame.theme.info,
                onPress: entry.run,
              },
            )
          } else {
            text(frame, x, footerRect.y, label, frame.theme.muted)
          }
          x += width + 2
        }
      }
    }

    if (ctx.confirmDialog) {
      const cd = ctx.confirmDialog
      const w = Math.min(64, Math.max(40, frame.rect.columns - 8))
      Dialog.Root(
        frame,
        {
          id: "confirm-dialog",
          title: ` Confirm: ${cd.title} `,
          open: true,
          dismissible: true,
          onOpenChange: (open) => {
            if (!open) ctx.confirmDialog = null
          },
          keys: (key) => {
            if (key.name === "escape" || (key.name === "char" && key.text === "n")) {
              ctx.confirmDialog = null
              notify("cancelled")
              return true
            }
            if (key.name === "enter" || (key.name === "char" && key.text === "y")) {
              const run = cd.onConfirm
              ctx.confirmDialog = null
              run()
              return true
            }
            return true
          },
        },
        (d) =>
          Dialog.Content(
            d,
            {
              x: Math.max(2, Math.floor((frame.rect.columns - w) / 2)),
              y: Math.max(2, Math.floor(frame.rect.rows / 3)),
              columns: w,
              rows: 5,
            },
            (part) => {
              const r = part.rect
              text(frame, r.x + 1, r.y + 1, truncate(cd.message, r.columns - 2), frame.theme.primary)
              renderSemanticButton(frame, { x: r.x + 1, y: r.y + 3, columns: 11, rows: 1 }, {
                id: "confirm-dialog-yes",
                label: "Confirm",
                style: frame.theme.destructive,
                onPress: () => {
                  const run = cd.onConfirm
                  ctx.confirmDialog = null
                  run()
                },
              })
              renderSemanticButton(frame, { x: r.x + 13, y: r.y + 3, columns: 10, rows: 1 }, {
                id: "confirm-dialog-cancel",
                label: "Cancel",
                style: frame.theme.info,
                onPress: () => {
                  ctx.confirmDialog = null
                  notify("cancelled")
                },
              })
              text(frame, r.x + 25, r.y + 3, truncate("Enter/y · Esc/n", Math.max(0, r.columns - 27)), frame.theme.muted)
            },
          ),
      )
    }

    if (ctx.palette.open) {
      renderCommandPalette(
        frame,
        ctx.palette,
        buildPaletteActions(),
        () => {
          ctx.palette.open = false
        },
        (action) => {
          ctx.confirmDialog = { title: action.label, message: action.danger ?? "Are you sure?", onConfirm: action.run }
        },
      )
    }

    if (ctx.helpOpen) {
      const helpW = Math.min(96, Math.max(54, frame.rect.columns - 4))
      const helpH = Math.min(16, Math.max(11, frame.rect.rows - 4))
      Dialog.Root(
        frame,
        {
          id: "help-dialog",
          title: " Empyrean Keymap & Quick Guide ",
          open: ctx.helpOpen,
          dismissible: true,
          onOpenChange: (open) => (ctx.helpOpen = open),
          keys: (key) => {
            if (key.name === "escape" || (key.name === "char" && key.text === "?")) {
              ctx.helpOpen = false
              return true
            }
            return false
          },
        },
        (d) =>
          Dialog.Content(
            d,
            {
              x: Math.max(2, Math.floor((frame.rect.columns - helpW) / 2)),
              y: Math.max(2, Math.floor((frame.rect.rows - helpH) / 2)),
              columns: helpW,
              rows: helpH,
            },
            (part) => {
              const r = part.rect
              const lines = [
                "6-Tab Workspace:  [1] Models   [2] Access   [3] Chat   [4] Library   [5] Monitor   [6] Settings",
                "Global Keys    :  Ctrl+K Palette · 1-6 Tabs (Ctrl+1-6 even while typing) · ? Help · q Quit",
                "Key Grammar    :  Enter activates/inspects — never destructive · x arms a press-twice",
                "                  confirm for stops · Esc closes the innermost open thing, never jumps tabs",
                "Letters        :  per-view but stable — s starts what the view is about, r refreshes,",
                "                  / or f filters. The footer below always shows what works right now.",
                "Mouse          :  click buttons, tabs and inputs; one row click selects, a quick second",
                "                  click activates. Wheel scrolls lists/log panels. Plain text stays inert.",
                "Active Tab Shortcuts (rendered live from the dispatch table — they cannot lie):",
              ]
              lines.forEach((line, i) => {
                if (i < r.rows) {
                  text(frame, r.x + 1, r.y + i, truncate(line, r.columns - 2), i < 2 ? frame.theme.primary : undefined)
                }
              })
              if (r.rows > 9) {
                drawHelp(
                  frame,
                  { x: r.x + 1, y: r.y + 9, columns: Math.max(10, r.columns - 2), rows: 1 },
                  registry.footer(currentScope(), ctx).map((f) => ({ action: f.label, keys: [f.key], description: f.label })),
                  { style: frame.theme.info },
                )
              }
              if (r.rows > 9) {
                renderSemanticButton(frame, { x: r.x + 1, y: r.y + r.rows - 1, columns: 10, rows: 1 }, {
                  id: "help-close",
                  label: "Close",
                  style: frame.theme.info,
                  onPress: () => (ctx.helpOpen = false),
                })
                text(frame, r.x + 13, r.y + r.rows - 1, "Esc/? also closes", frame.theme.muted)
              }
            },
          ),
      )
    }
  }

  const keys = (key: Key): boolean => {
    /* Mouse reports that no semantic component consumed must never enter the keyboard
     * action registry: no action matches them, but the danger-confirm "any other key
     * cancels" rule would treat a click's release event as a cancellation — silently
     * disarming a confirm the user was clicking to complete. Mouse activation belongs
     * to semantic components; cancellation for mouse users is the explicit cancel button. */
    if ((key as { mouse?: unknown }).mouse !== undefined) return false

    if (matchesShortcut(key, "ctrl+c")) {
      hooks?.stop?.()
      return true
    }

    if (matchesShortcut(key, "ctrl+k")) {
      ctx.helpOpen = false
      ctx.palette.open = !ctx.palette.open
      if (ctx.palette.open) {
        ctx.palette.query = ""
        ctx.palette.selectedIndex = 0
      }
      return true
    }

    if (ctx.palette.open) {
      return false
    }

    if (ctx.network.vallumPeerInputOpen) {
      return false
    }

    if (ctx.helpOpen) {
      if (key.name === "escape" || (key.name === "char" && key.text === "?")) {
        ctx.helpOpen = false
        return true
      }
      return false
    }

    const activeTab = getActiveWorkspaceTab(ctx.screen)

    /* Esc: close the innermost open thing only — never switch tabs, never destroy state.
     * An armed danger confirm is the innermost thing of all. At top level, a small blip:
     * silence reads as a hang. */
    if (key.name === "escape") {
      if (registry.pendingConfirm(ctx) !== null) {
        registry.cancelPending()
        notify("cancelled")
        return true
      }
      if (closeInnermost(activeTab)) return true
      notify("nothing to close")
      return true
    }

    /* bare letters/digits typed into an input must never fire actions — they are text.
     * ctrl/alt-modified keys and non-character keys (enter, esc) are not text and pass. */
    const bareChar = key.name === "char" && !key.ctrl && !key.alt
    if (bareChar && isTypingInInput()) return false

    const result = registry.dispatch(key, currentScope(), ctx)
    if (result.confirmPrompt) notify(result.confirmPrompt)
    return result.handled
  }

  return {
    theme: RADIANCE_THEME,
    mouse: hooks?.mouse ?? !hooks?.headless,
    view,
    keys,
  }
}

/* Every action an agent attempts through the control socket lands in an append-only
 * audit log — automation is powerful specifically because it is invisible, so it must
 * not be. The log is size-capped: visibility that itself becomes a disk leak would be
 * its own bug. */
const AGENT_AUDIT_MAX_BYTES = 512 * 1024
function auditAgentAction(entry: Record<string, unknown>): void {
  try {
    mkdirSync(PATHS.userConfigDir, { recursive: true })
    const file = join(PATHS.userConfigDir, "agent-audit.jsonl")
    try {
      if (statSync(file).size > AGENT_AUDIT_MAX_BYTES) {
        renameSync(file, `${file}.1`)
      }
    } catch {
      // no log yet
    }
    appendFileSync(file, `${JSON.stringify({ ts: new Date().toISOString(), ...entry })}\n`)
  } catch {
    // auditing never breaks the app
  }
}

async function runCli(): Promise<void> {
  const userConfigForAgent = loadUserConfig()
  const agent = agentServer({
    name: "radtui",
    allow: (action) => {
      const mode = userConfigForAgent.agentAccess ?? "full"
      const permitted = mode === "full"
      auditAgentAction({
        ref: action.ref,
        component: action.component,
        action: action.action,
        args: action.args.map((a) => a.slice(0, 80)),
        permitted,
      })
      return permitted
    },
  })
  if (agent.serve()) {
    return
  }

  const args = process.argv.slice(2)
  const userConfig = loadUserConfig()
  if (args.length > 0) {
    const res = await dispatchCliSubcommand(args, userConfig)
    if (res.handled) {
      if (res.exitCode !== 0) process.exitCode = res.exitCode
      return
    }
    console.error(`Unknown command: ${args[0]}\n`)
    console.error(formatHelpText())
    process.exitCode = 1
    return
  }

  const ctx = createAppContext()
  let appRef: ReturnType<typeof runApp> | null = null
  const opts = createRadTuiApp(ctx, {
    redraw: () => appRef?.redraw(),
    stop: () => appRef?.stop(),
  })
  /* "off" never opens the socket at all; "readonly" still serves snapshots but the
   * allow gate above denies every act step */
  appRef = runApp({ ...opts, agent: (userConfigForAgent.agentAccess ?? "full") === "off" ? undefined : agent })

  let portlessCached = ""
  let watcher: ReturnType<typeof startRadcoreWatch> = null
  let watcherMode: "passive" | "normal" | "debug" | null = null
  let watcherKey = ""
  const configureWatcher = () => {
    const mode = ctx.userConfig.telemetryMode
    const shouldWatch = !process.env.RADTUI_NO_RADCORE && Boolean(findRadcoreBin())
    if (!shouldWatch) {
      watcher?.stop()
      watcher = null
      watcherMode = null
      watcherKey = ""
      return
    }
    const desiredMode: "passive" | "normal" | "debug" = mode
    const desiredKey = ctx.userConfig.apiKey ?? ""
    if (watcher && watcherMode === desiredMode && watcherKey === desiredKey) return
    watcher?.stop()
    watcherMode = desiredMode
    watcherKey = desiredKey
    watcher = startRadcoreWatch(
      {
        port: ctx.userConfig.port,
        intervalMs: telemetryModeTimings(desiredMode).watcherIntervalMs ?? 5000,
        apiKey: ctx.userConfig.apiKey,
        passive: desiredMode === "passive",
      },
      (payload) => {
        ctx.telemetry = radcorePayloadToTelemetry(payload, ctx.telemetry, portlessCached)
        if (getActiveWorkspaceTab(ctx.screen) === "logs") refreshLogsState(ctx.logs)
        appRef?.redraw()
      },
    )
    if (!watcher) watcherMode = null
  }
  configureWatcher()
  const watcherConfigTimer = setInterval(configureWatcher, 1000)

  let fallbackAuthFailures = 0
  let fallbackNextApiProbeAt = 0
  let fallbackRefreshInFlight = false
  const refreshFallbackOrLogs = async () => {
    if (fallbackRefreshInFlight) return
    fallbackRefreshInFlight = true
    try {
      portlessCached = await probePortlessUrl(ctx.userConfig.portlessName)
      if (!watcher) {
        const passive = ctx.userConfig.telemetryMode === "passive"
        const includeApi = !passive && Date.now() >= fallbackNextApiProbeAt
        const snap = await pollTelemetry(
          ctx.userConfig.port,
          ctx.userConfig.apiKey,
          ctx.userConfig.vallum.binPath,
          ctx.userConfig.portlessName,
          { includeApi },
        )
        if (includeApi) {
          if (snap.authRequired) {
            fallbackAuthFailures += 1
            fallbackNextApiProbeAt = Date.now() + telemetryAuthBackoffMs(fallbackAuthFailures)
          } else {
            fallbackAuthFailures = 0
            fallbackNextApiProbeAt = 0
          }
        } else if (fallbackAuthFailures > 0) {
          snap.authRequired = true
        }
        ctx.telemetry = snap
      }
      if (getActiveWorkspaceTab(ctx.screen) === "logs") refreshLogsState(ctx.logs)
      appRef?.redraw()
    } finally {
      fallbackRefreshInFlight = false
    }
  }

  let telemetryDisposed = false
  let refreshTimer: NodeJS.Timeout | null = null
  const scheduleRefresh = () => {
    if (telemetryDisposed) return
    const delay = telemetryModeTimings(ctx.userConfig.telemetryMode).fallbackIntervalMs
    refreshTimer = setTimeout(() => {
      void refreshFallbackOrLogs().then(scheduleRefresh, scheduleRefresh)
    }, delay)
  }
  void refreshFallbackOrLogs().then(scheduleRefresh, scheduleRefresh)
  await appRef.done()
  telemetryDisposed = true
  if (refreshTimer) clearTimeout(refreshTimer)
  clearInterval(watcherConfigTimer)
  watcher?.stop()
  /* tui 0.5's agentServer.listen() discards the stop function of its unix-socket server
   * (framework bug), so the listener plus the raw-mode stdin reader outlive the TUI and
   * the event loop never drains: q appeared to "hang" on a shell prompt that never came.
   * The app is done by definition here — exit explicitly instead of waiting on handles
   * whose owners are already gone. */
  process.exit(process.exitCode ?? 0)
}

const isMain = process.argv[1] && import.meta.url === `file://${process.argv[1]}`
if (isMain) {
  void runCli()
}
