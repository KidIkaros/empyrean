#!/usr/bin/env -S node --no-warnings
import {
  type AppOptions,
  defaultTheme,
  Dialog,
  type Frame,
  type Key,
  matchesShortcut,
  runApp,
  split,
  text,
  type Theme,
  truncate,
} from "tui"
import { agentServer } from "tui/agent"
import { dispatchCliSubcommand, formatHelpText } from "./cli.ts"
import { type BindMode, loadUserConfig, PATHS, type RadTuiUserConfig, saveUserConfig } from "./config.ts"
import {
  discoverConvertSources,
  discoverPresets,
  discoverRecipes,
  getDisplayHost,
  loadBenchScorecard,
  manageFleetModel,
  pollTelemetry,
  resolveBindHost,
  runRadAutotune,
  startRadianceServer,
  stopRadianceServer,
  testRadianceApi,
  type TelemetrySnapshot,
} from "./system.ts"
import { createInitialChatState, renderChatView } from "./views/chat.ts"
import {
  createInitialConvertState,
  renderConvertView,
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
  renderDownloadView,
  startHfDownload,
} from "./views/download.ts"
import { type HomeState, renderHomeView } from "./views/home.ts"
import { type LogsBenchState, refreshLogsState, renderLogsBenchView } from "./views/logs.ts"
import { matchFleetEntry, type ModelsState, renderModelsView } from "./views/models.ts"
import {
  createInitialNetworkState,
  cycleVallumMode,
  getRemoteCopyCommand,
  launchVallumPairing,
  renderNetworkView,
  toggleRandomApiKey,
} from "./views/network.ts"

export type ScreenId = "home" | "models" | "chat" | "download" | "convert" | "network" | "logs"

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
  toast: string
  toastAt: number
  userConfig: RadTuiUserConfig
  telemetry: TelemetrySnapshot
  home: HomeState
  models: ModelsState
  chat: ReturnType<typeof createInitialChatState>
  download: DownloadState
  convert: ReturnType<typeof createInitialConvertState>
  network: ReturnType<typeof createInitialNetworkState>
  logs: LogsBenchState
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
    portlessUrl: "",
    tailscaleOnline: false,
    tailscaleIp: "",
    tailscaleHost: "",
    tailscaleDnsName: "",
    tailscaleHttpsUrl: "",
    tailscalePeers: [],
    lanIp: "127.0.0.1",
    vallumAvailable: false,
  }

  const logsState: LogsBenchState = {
    scorecard,
    logLines: [],
    lastLogRefresh: 0,
    logFilter: "all",
  }
  refreshLogsState(logsState)

  return {
    screen: "home",
    helpOpen: false,
    toast: "",
    toastAt: 0,
    userConfig,
    telemetry,
    home: { selectedAction: "models" },
    models: {
      presets,
      selectedId: presets[0]?.id ?? "",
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
    network: createInitialNetworkState(userConfig.bindMode),
    logs: logsState,
  }
}

export function createRadTuiApp(
  ctx: RadTuiAppContext,
  hooks?: {
    redraw?: () => void
    stop?: () => void
    headless?: boolean
  },
): AppOptions {
  const refreshLibrary = () => {
    ctx.models.presets = discoverPresets()
    ctx.convert.sources = discoverConvertSources(ctx.convert.recipes)
  }

  const notify = (msg: string) => {
    ctx.toast = msg
    ctx.toastAt = Date.now()
    hooks?.redraw?.()
  }

  const startDownloadAndRefresh = () => {
    startHfDownload(ctx.download, ctx.userConfig, () => hooks?.redraw?.(), (radPath) => {
      refreshLibrary()
      void triggerTelemetryRefresh()
      notify(`Ready to serve: ${radPath}`)
    })
  }

  const triggerTelemetryRefresh = async () => {
    const snap = await pollTelemetry(
      ctx.userConfig.port,
      ctx.userConfig.apiKey,
      ctx.userConfig.vallum.binPath,
      ctx.userConfig.portlessName,
    )
    ctx.telemetry = snap
    if (ctx.screen === "logs") refreshLogsState(ctx.logs)
    hooks?.redraw?.()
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
        if (res.ok) {
          notify(`Auto-tuned & added ${friendly} to Fleet!`)
        } else {
          notify(`Auto-tune failed (exit ${res.code})`)
        }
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

  const launchTargetModel = (targetId: string, friendly: string) => {
    const displayHost = getDisplayHost(ctx.userConfig.bindMode, ctx.telemetry)
    const cleanProgress = (line: string) =>
      line.replace(/\b0\.0\.0\.0\b/g, displayHost)
    ctx.models.busyMessage = `Starting ${friendly} on ${displayHost}:${ctx.userConfig.port} (~35–95s)...`
    notify(`Starting ${friendly}...`)
    startRadianceServer(
      targetId,
      ctx.userConfig,
      ctx.telemetry,
      (line) => {
        ctx.models.busyMessage = cleanProgress(line)
        hooks?.redraw?.()
      },
      (code) => {
        ctx.models.busyMessage = code === 0 ? "" : `Could not start (${code})`
        if (code === 0) {
          if (ctx.models.returnToNetworkAfterStart) {
            ctx.models.returnToNetworkAfterStart = false
            ctx.screen = "network"
          } else if (targetId === "fleet") {
            notify("Fleet daemon ready! Pick any model below to warm & use it.")
          } else {
            notify(`${friendly} is ready on http://${displayHost}:${ctx.userConfig.port}/v1!`)
          }
        }
        void triggerTelemetryRefresh()
      },
    )
  }

  const startModelById = (targetId: string) => {
    const preset = ctx.models.presets.find((p) => p.id === targetId)
    const friendly = preset?.friendlyName ?? targetId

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
        ctx.models.busyMessage = `Warming ${friendly} in Fleet...`
        notify(`Warming ${friendly} into VRAM...`)
        void manageFleetModel(ctx.userConfig, ctx.telemetry, fm.id, "load").then((res) => {
          ctx.models.busyMessage = res.ok ? "" : `Warm failed: ${res.message}`
          void triggerTelemetryRefresh()
          notify(res.ok ? `${friendly} is live in Fleet!` : `Could not warm ${friendly}: ${res.message}`)
        })
        return
      }
      if (preset?.radPath) {
        autotuneModelById(targetId)
        return
      }
      notify("Select any .rad model to wake or auto-tune into Fleet.")
      return
    }

    if (ctx.telemetry.serverRunning) {
      const same =
        preset &&
        (ctx.telemetry.serverTarget === preset.id ||
          ctx.telemetry.loadedModelId === preset.modelId ||
          ctx.telemetry.serverTarget === preset.radPath)
      if (same) {
        stopActiveServer(false)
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
          launchTargetModel(targetId, friendly)
        },
      )
      return
    }
    launchTargetModel(targetId, friendly)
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

  const activeFooterHint = (): string => {
    if (ctx.helpOpen) return "Esc or ? Close guide"
    switch (ctx.screen) {
      case "home":
        return "↑/↓ Move  ·  Enter Open  ·  ? Guide  ·  q Quit"
      case "models":
        if (ctx.models.filterActive) return "Type filter text  ·  Enter Apply  ·  Esc Done"
        return ctx.models.advancedOpen
          ? "b Network  ·  c Context  ·  k KV  ·  t AutoTune  ·  r Rescan  ·  u Unload  ·  x Stop  ·  Esc Close"
          : ctx.telemetry.fleet
            ? "↑/↓ Pick  ·  Enter Wake/Chat  ·  u Unload  ·  t AutoTune  ·  / Filter  ·  r Rescan  ·  a Adv  ·  Esc Home"
            : "↑/↓ Pick  ·  Enter Start/Stop  ·  / Filter  ·  r Rescan  ·  a Advanced  ·  Esc Home"
      case "chat":
        return "Enter Send  ·  Ctrl+G Visual Cards  ·  Esc Home"
      case "download":
        if (ctx.download.step === 1) return "1-3 Feeds  ·  / Search HF or org/repo  ·  r Refresh  ·  Enter Inspect  ·  Esc Home"
        if (ctx.download.step === 2) return "Enter Start  ·  a Auto-Convert  ·  r Recipe  ·  c Ctx  ·  Esc Back"
        return ctx.download.running ? "Downloading / Converting...  ·  Esc Cancel" : "↑/↓ Scroll Log  ·  Esc Back"
      case "convert":
        if (ctx.convert.step === 1) return "↑/↓ Pick Model  ·  Enter Next  ·  u Toggle Unsupported  ·  / Search  ·  Esc Home"
        if (ctx.convert.step === 2) return "↑/↓ Pick Format  ·  Enter Preflight  ·  a All Recipes  ·  Esc Back"
        return ctx.convert.running
          ? "Converting in progress...  ·  Esc Cancel"
          : "Enter Start Convert  ·  c Context  ·  o Output Path  ·  Esc Back"
      case "network":
        if (ctx.network.subview === "vallum") {
          return "m Mode  ·  r Launch vallum-demo  ·  e Server  ·  w Phrase  ·  Esc Back"
        }
        return ctx.telemetry.serverRunning
          ? "↑/↓ Switch Access  ·  Enter Apply  ·  y Copy Cmd  ·  t Test API  ·  k Password  ·  v Vallum  ·  Esc Home"
          : "↑/↓ Choose Access  ·  Enter Pick Model  ·  k Password  ·  v Vallum  ·  Esc Home"
      case "logs":
        return "↑/↓ Scroll Logs  ·  f Filter  ·  r Refresh  ·  Esc Home"
    }
  }

  const view = (frame: Frame) => {
    const [topRect, ruleRect, bodyRect, footerRect] = split(frame.rect, "rows", [1, 1, -1, 1])

    if (topRect) {
      const leftBrand = "  Radiance"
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
        : ctx.telemetry.serverRunning
          ? `◐ Starting: ${activeName}`
          : "○ Ready"
      const statusStyle = ctx.telemetry.apiReady
        ? frame.theme.success
        : ctx.telemetry.serverRunning
          ? frame.theme.warning
          : frame.theme.muted
      text(frame, topRect.x + leftBrand.length + 2, topRect.y, statusStr, statusStyle)

      const usedGB = (ctx.telemetry.vramUsedBytes / 1024 ** 3).toFixed(1)
      const totalGB = (ctx.telemetry.vramTotalBytes / 1024 ** 3).toFixed(1)
      const gpuRight = `GPU ${usedGB} / ${totalGB} GB  `
      if (topRect.columns > gpuRight.length + 28) {
        text(frame, topRect.x + topRect.columns - gpuRight.length, topRect.y, gpuRight, frame.theme.muted)
      }
    }

    if (ruleRect) {
      text(frame, ruleRect.x + 1, ruleRect.y, "─".repeat(Math.max(1, ruleRect.columns - 2)), frame.theme.muted)
    }

    if (bodyRect) {
      switch (ctx.screen) {
        case "home":
          renderHomeView(frame, bodyRect, ctx.home, ctx.telemetry, ctx.userConfig, ctx.models.presets, (action) => {
            if (action === "stop") {
              stopActiveServer(false)
              return
            }
            if (action === "logs") refreshLogsState(ctx.logs)
            if (action === "models" || action === "convert") {
              if (!hooks?.headless) refreshLibrary()
              ctx.models.filterActive = false
            }
            if (action === "download" && !hooks?.headless && !ctx.download.feedLoaded && !ctx.download.searching) {
              void loadDynamicFeed(ctx.download, ctx.download.feedTab, () => hooks?.redraw?.())
            }
            if (
              action === "models" ||
              action === "chat" ||
              action === "download" ||
              action === "convert" ||
              action === "network" ||
              action === "logs"
            ) {
              ctx.screen = action
            }
          })
          break
        case "download":
          renderDownloadView(
            frame,
            bodyRect,
            ctx.download,
            ctx.userConfig,
            (repoId) => {
              void inspectSelectedRepo(ctx.download, repoId, ctx.userConfig, () => hooks?.redraw?.())
            },
            () => hooks?.redraw?.(),
            startDownloadAndRefresh,
          )
          break
        case "models":
          renderModelsView(
            frame,
            bodyRect,
            ctx.models,
            ctx.telemetry,
            ctx.userConfig,
            (id) => (ctx.models.selectedId = id),
            (id) => startModelById(id),
          )
          break
        case "chat":
          renderChatView(frame, bodyRect, ctx.chat, ctx.telemetry, ctx.userConfig, () => hooks?.redraw?.())
          break
        case "convert":
          renderConvertView(
            frame,
            bodyRect,
            ctx.convert,
            (srcId) => syncSelectedConvertSource(ctx.convert, srcId),
            (recName) => {
              ctx.convert.selectedRecipeName = recName
              ctx.convert.planResult = null
            },
            () => hooks?.redraw?.(),
            {
              onEnterStep3: () => {
                if (!hooks?.headless) runConvertPreflight(ctx.convert, () => hooks?.redraw?.())
              },
              onIncompatibleBlocked: (reason) => notify(`Cannot convert: ${reason}`),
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
                ctx.userConfig.bindMode = choice
                persistConfig()
                const label =
                  choice === "localhost" ? "This computer only" : choice === "tailnet" ? "Tailscale tailnet" : "Home LAN"
                if (!ctx.telemetry.serverRunning) {
                  if (!hooks?.headless) refreshLibrary()
                  ctx.models.filterActive = false
                  ctx.models.returnToNetworkAfterStart = choice !== "localhost"
                  ctx.screen = "models"
                  notify(`${label} saved — press Enter on a model to start serving!`)
                } else {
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
              }
            },
            () => persistConfig(),
          )
          break
        case "logs":
          renderLogsBenchView(frame, bodyRect, ctx.logs, ctx.telemetry)
          break
      }
    }

    if (footerRect) {
      const activeToast = ctx.toast && Date.now() - ctx.toastAt < 6500 ? ctx.toast : ""
      text(
        frame,
        footerRect.x + 2,
        footerRect.y,
        truncate(activeToast || activeFooterHint(), footerRect.columns - 4),
        activeToast ? frame.theme.warning : frame.theme.muted,
      )
    }

    if (ctx.helpOpen) {
      Dialog.Root(
        frame,
        {
          id: "help-dialog",
          title: " Radiance Quick Guide ",
          open: ctx.helpOpen,
          onOpenChange: (open) => (ctx.helpOpen = open),
        },
        (d) =>
          Dialog.Content(
            d,
            {
              x: Math.max(2, Math.floor((frame.rect.columns - 66) / 2)),
              y: Math.max(2, Math.floor((frame.rect.rows - 14) / 2)),
              columns: Math.min(66, frame.rect.columns - 4),
              rows: Math.min(14, frame.rect.rows - 4),
            },
            (part) => {
              const r = part.rect
              const lines = [
                "You only need three keys anywhere in Radiance:",
                "  ↑ / ↓   Move up and down",
                "  Enter   Pick, start, or advance to the next step",
                "  Esc     Go back (or return Home)",
                "",
                "Recommended daily model: Qwen 3.8 27B (best for Hermes).",
                "Fast lightweight option: Gemma 4 E4B (~7 GB VRAM).",
                "Sharing with another PC: Home -> Share with Another Computer.",
                "",
                "Press Esc or ? to close.",
              ]
              lines.forEach((line, i) => {
                if (i < r.rows) {
                  text(frame, r.x + 1, r.y + i, truncate(line, r.columns - 2), i === 0 ? frame.theme.primary : undefined)
                }
              })
            },
          ),
      )
    }
  }

  const keys = (key: Key, frame: Frame): boolean => {
    if (matchesShortcut(key, "ctrl+c")) {
      hooks?.stop?.()
      return true
    }

    if (ctx.helpOpen) {
      if (key.name === "escape" || (key.name === "char" && key.text === "?")) {
        ctx.helpOpen = false
        return true
      }
      return false
    }

    if (key.name === "escape") {
      if (ctx.screen === "models" && ctx.models.filterActive) {
        ctx.models.filterActive = false
        return true
      }
      if (ctx.screen === "models" && ctx.models.advancedOpen) {
        ctx.models.advancedOpen = false
        return true
      }
      if (ctx.screen === "download") {
        if (ctx.download.inputActive) {
          ctx.download.inputActive = false
          return true
        }
        if (ctx.download.step === 3 && ctx.download.running) {
          ctx.download.cancelFn?.()
          ctx.download.running = false
          ctx.download.statusLine = "Download cancelled"
          return true
        }
        if (ctx.download.step > 1) {
          ctx.download.step = (ctx.download.step - 1) as 1 | 2
          return true
        }
      }
      if (ctx.screen === "convert") {
        if (ctx.convert.filterActive) {
          ctx.convert.filterActive = false
          return true
        }
        if (ctx.convert.editingOutput) {
          ctx.convert.editingOutput = false
          return true
        }
        if (ctx.convert.step === 3 && ctx.convert.running) {
          ctx.convert.child?.kill("SIGTERM")
          ctx.convert.running = false
          ctx.convert.statusLine = "Conversion cancelled"
          return true
        }
        if (ctx.convert.step > 1) {
          ctx.convert.step = (ctx.convert.step - 1) as 1 | 2
          return true
        }
      }
      if (ctx.screen === "network") {
        if (ctx.network.editingField !== "none") {
          ctx.network.editingField = "none"
          return true
        }
        if (ctx.network.subview === "vallum") {
          ctx.network.subview = "access"
          return true
        }
      }
      if (ctx.screen !== "home") {
        if (ctx.screen === "models") {
          ctx.models.returnToNetworkAfterStart = false
        }
        ctx.screen = "home"
        return true
      }
      return false
    }

    const ch = key.name === "char" && key.alone ? key.text : ""

    if (ch === "?" && ctx.screen !== "chat") {
      ctx.helpOpen = true
      return true
    }

    if (ch === "q" && ctx.screen === "home") {
      hooks?.stop?.()
      return true
    }

    if (ctx.screen === "models" && !ctx.models.filterActive) {
      if (ch === "/") {
        ctx.models.filterActive = true
        return true
      }
      if (ch === "r") {
        refreshLibrary()
        void triggerTelemetryRefresh()
        notify(`Rescanned PC & SSDs (${ctx.models.presets.length} entries)`)
        return true
      }
      if (ch === "u") {
        unloadResidentFleetModel()
        return true
      }
      if (ch === "t") {
        autotuneModelById(ctx.models.selectedId)
        return true
      }
      if (ch === "a") {
        ctx.models.advancedOpen = !ctx.models.advancedOpen
        return true
      }
      if (ch === "s") {
        startModelById(ctx.models.selectedId)
        return true
      }
      if (ch === "x") {
        stopActiveServer(false)
        return true
      }
      if (ch === "X") {
        stopActiveServer(true)
        return true
      }
      if (ch === "b") {
        cycleBind()
        return true
      }
      if (ch === "c") {
        cycleCtx()
        notify(`Context window: ${ctx.userConfig.ctxOverride ?? "Preset default"}`)
        return true
      }
      if (ch === "k") {
        cycleKv()
        notify(`KV cache mode: ${ctx.userConfig.kvOverride || "Preset default"}`)
        return true
      }
    }

    if (ctx.screen === "chat") {
      if (matchesShortcut(key, "ctrl+g")) {
        ctx.userConfig.genUiEnabled = !ctx.userConfig.genUiEnabled
        persistConfig()
        notify(`Visual UI Cards: ${ctx.userConfig.genUiEnabled ? "ON" : "OFF"}`)
        return true
      }
      if (matchesShortcut(key, "ctrl+x") && ctx.chat.streaming) {
        ctx.chat.abortCtrl?.abort()
        return true
      }
      if (!ctx.telemetry.apiReady && ctx.chat.messages.length === 0 && ch === "s") {
        startModelById("qwen38")
        return true
      }
    }

    if (ctx.screen === "download") {
      if (ctx.download.step === 1 && !ctx.download.inputActive) {
        if (ch === "/" || ch === "i") {
          ctx.download.inputActive = true
          return true
        }
        if (ch === "1") {
          void loadDynamicFeed(ctx.download, "radiance", () => hooks?.redraw?.())
          return true
        }
        if (ch === "2") {
          void loadDynamicFeed(ctx.download, "gguf", () => hooks?.redraw?.())
          return true
        }
        if (ch === "3") {
          void loadDynamicFeed(ctx.download, "trending", () => hooks?.redraw?.())
          return true
        }
        if (ch === "r") {
          void loadDynamicFeed(ctx.download, ctx.download.feedTab, () => hooks?.redraw?.())
          return true
        }
      }
      if (ctx.download.step === 2 && !ctx.download.running) {
        if (ch === "a" && ctx.download.inspection?.needsConvert) {
          ctx.download.autoConvert = !ctx.download.autoConvert
          rebuildDownloadPlan(ctx.download, ctx.userConfig)
          notify(`Auto-convert to .rad: ${ctx.download.autoConvert ? "ON" : "OFF"}`)
          return true
        }
        if (ch === "r" && ctx.download.recipeChoices.length > 0) {
          ctx.download.recipeIndex = (ctx.download.recipeIndex + 1) % ctx.download.recipeChoices.length
          rebuildDownloadPlan(ctx.download, ctx.userConfig)
          notify(`Recipe: ${ctx.download.plan?.recipeName}`)
          return true
        }
        if (ch === "c") {
          ctx.download.ctxIndex = (ctx.download.ctxIndex + 1) % ctx.download.ctxOptions.length
          rebuildDownloadPlan(ctx.download, ctx.userConfig)
          notify(`Context: ${Math.round((ctx.download.plan?.maxCtx ?? 65536) / 1024)}K`)
          return true
        }
        if ((ch === "d" || key.name === "enter") && ctx.download.plan) {
          startDownloadAndRefresh()
          return true
        }
      }
    }

    if (ctx.screen === "convert") {
      if (ctx.convert.step === 1 && !ctx.convert.filterActive) {
        if (ch === "/") {
          ctx.convert.filterActive = true
          return true
        }
        if (ch === "u") {
          ctx.convert.showIncompatible = !ctx.convert.showIncompatible
          notify(ctx.convert.showIncompatible ? "Showing incompatible sources too" : "Hiding incompatible sources")
          return true
        }
      }
      if (ctx.convert.step === 2 && ch === "a") {
        ctx.convert.showAllRecipes = !ctx.convert.showAllRecipes
        return true
      }
      if (ctx.convert.step === 3 && !ctx.convert.editingOutput) {
        if (ch === "c") {
          ctx.convert.ctxIndex = (ctx.convert.ctxIndex + 1) % ctx.convert.ctxOptions.length
          if (!hooks?.headless) runConvertPreflight(ctx.convert, () => hooks?.redraw?.())
          return true
        }
        if (ch === "o") {
          ctx.convert.editingOutput = true
          return true
        }
        if (key.name === "enter" && !ctx.convert.running) {
          startConversion(
            ctx.convert,
            () => hooks?.redraw?.(),
            (outRad) => {
              refreshLibrary()
              void triggerTelemetryRefresh()
              notify(`Converted & added: ${outRad}`)
            },
          )
          return true
        }
      }
    }

    if (ctx.screen === "network") {
      if (ctx.network.subview === "access") {
        if (ch === "k") {
          const newKey = toggleRandomApiKey(ctx.userConfig)
          persistConfig()
          notify(newKey ? "Generated API password" : "Cleared API password")
          return true
        }
        if (ch === "y") {
          const { hermesCmd } = getRemoteCopyCommand(ctx.userConfig, ctx.telemetry)
          frame.copy(hermesCmd)
          notify("Copied remote OMH command to clipboard")
          return true
        }
        if (ch === "v") {
          ctx.network.subview = "vallum"
          return true
        }
        if (ch === "t" && !ctx.network.apiTestRunning) {
          ctx.network.apiTestRunning = true
          ctx.network.apiTestLine = "Testing /health, /v1/models & live reply..."
          notify("Testing Radiance API...")
          void testRadianceApi(ctx.userConfig, ctx.telemetry).then((res) => {
            ctx.network.apiTestRunning = false
            ctx.network.apiTestLine = res.ok
              ? `PASS (${res.modelId}) · TTFT ${Math.round(res.ttftMs)}ms · ${res.tokPerSec.toFixed(1)} tok/s · "${res.replyPreview}"`
              : `FAIL: ${res.error}`
            notify(res.ok ? `API PASS · ${res.tokPerSec.toFixed(1)} tok/s` : `API FAIL: ${res.error}`)
          })
          return true
        }
      } else if (ctx.network.subview === "vallum" && ctx.network.editingField === "none") {
        if (ch === "m") {
          const vm = cycleVallumMode(ctx.userConfig)
          persistConfig()
          notify(`Vallum mode: ${vm}`)
          return true
        }
        if (ch === "e") {
          ctx.network.editingField = "rendezvous"
          return true
        }
        if (ch === "w") {
          ctx.network.editingField = "phrase"
          return true
        }
        if (ch === "r") {
          launchVallumPairing(ctx.network, ctx.userConfig, ctx.telemetry, () => hooks?.redraw?.())
          return true
        }
      }
    }

    if (ctx.screen === "logs" && ch === "r") {
      refreshLogsState(ctx.logs)
      ctx.logs.scorecard = loadBenchScorecard()
      notify("Refreshed scorecard and logs")
      return true
    }
    if (ctx.screen === "logs" && ch === "f") {
      const order = ["all", "errors", "requests"] as const
      ctx.logs.logFilter = order[(order.indexOf(ctx.logs.logFilter) + 1) % order.length]!
      notify(`Log filter: ${ctx.logs.logFilter}`)
      return true
    }

    return false
  }

  return {
    theme: RADIANCE_THEME,
    mouse: !hooks?.headless,
    view,
    keys,
  }
}

async function runCli(): Promise<void> {
  const agent = agentServer({
    name: "radtui",
    allow: () => true,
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
  appRef = runApp({ ...opts, agent })

  const refresh = async () => {
    const snap = await pollTelemetry(
      ctx.userConfig.port,
      ctx.userConfig.apiKey,
      ctx.userConfig.vallum.binPath,
      ctx.userConfig.portlessName,
    )
    ctx.telemetry = snap
    if (ctx.screen === "logs") refreshLogsState(ctx.logs)
    appRef?.redraw()
  }

  void refresh()
  const timer = setInterval(() => void refresh(), 1500)
  await appRef.done()
  clearInterval(timer)
}

const isMain = process.argv[1] && import.meta.url === `file://${process.argv[1]}`
if (isMain) {
  void runCli()
}
