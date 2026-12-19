/* The application behaviors: every action the registry, the views, and the key handler can
 * invoke, extracted verbatim from what was the top of createRadTuiApp. They are one factory
 * because they capture each other mutually — the sibling references inside resolve exactly
 * as they did when these were siblings in one function body. ctx is the state; this module
 * is the behavior. Nothing here knows about the registry or the frame assembly — the one
 * frame touch (copying text to the clipboard) reaches the frame through deps.getFrame. */
import { join } from "node:path"
import type { Frame } from "tui"
import type { BindMode } from "./config.ts"
import { PATHS, saveUserConfig } from "./config.ts"
import { findRadcoreBin, runRadcorePreflight } from "./radcore.ts"
import { canUseNativeFleetForPreset, containerSupportCached, discoverConvertSources, mergeEndpointRows, discoverPresets, getDisplayHost, manageFleetModel, pollTelemetry, resolveBindHost, runRadAutotune, runRadConvertPlanCheck, diagnoseServerStartFailure, startRadianceServer, stopRadianceServer, testRadianceApi, verifyFleetHasModel,
  mergeTelemetrySnapshot,
} from "./system.ts"
import { startSupervisedFleet } from "./fleet-control.ts"
import { getEffectiveQuantFlags } from "./views/convert.ts"
import { loadDynamicFeed, rebuildDownloadPlan, startHfDownload } from "./views/download.ts"
import { getHubFitRows } from "./views/hub.ts"
import { refreshLogsState } from "./views/logs.ts"
import { matchFleetEntry } from "./views/models.ts"
import { getRemoteCopyCommand } from "./views/network.ts"
import { buildSettingsRows, cycleAgentAccess, cycleTelemetryMode } from "./views/settings.ts"
import type { RadTuiAppContext, WorkspaceTabId } from "./context.ts"
import { getActiveWorkspaceTab } from "./context.ts"

export interface RadTuiHooks {
  redraw?: () => void
  stop?: () => void
  headless?: boolean
  /** Test harnesses may enable mouse routing explicitly; interactive mode defaults on. */
  mouse?: boolean
}

export interface AppActionsDeps {
  getFrame: () => Frame | null
}

export function createAppActions(
  ctx: RadTuiAppContext,
  hooks: RadTuiHooks | undefined,
  deps: AppActionsDeps,
) {
  /* activation must resolve rows against the SAME list the view renders — local catalog
   * plus endpoint-discovered rows — or a clicked endpoint row would fall through to
   * dead-end toasts. */
  const effectivePresets = () => mergeEndpointRows(ctx.models.presets, ctx.telemetry.apiModels ?? [])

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
    mergeTelemetrySnapshot(ctx, snap)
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
    const preset = effectivePresets().find((p) => p.id === targetId)
    if (preset?.endpointOnly) {
      notify(`${preset.friendlyName} is served by the endpoint — autotune applies to local containers, which this machine does not hold.`)
      return
    }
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
    const preset = effectivePresets().find((p) => p.id === targetId)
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
      ? `Starting Empyrean & warming ${friendly} on ${displayHost}:${ctx.userConfig.port}...`
      : `Starting ${friendly} on ${displayHost}:${ctx.userConfig.port} (~35–95s)...`
    notify(`Starting ${friendly}...`)
    const startServer = autoWarmFleetId
      ? startSupervisedFleet
      : (onOutput: (line: string) => void, onDone: (code: number) => void) =>
          startRadianceServer(effectiveTarget, ctx.userConfig, ctx.telemetry, onOutput, onDone)
    startServer(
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
          void manageFleetModel(ctx.userConfig, warmTel, autoWarmFleetId, "choose").then((res) => {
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
        const res = await manageFleetModel(ctx.userConfig, ctx.telemetry, v.entryId, "choose")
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
    const preset = effectivePresets().find((p) => p.id === targetId)
    const friendly = preset?.friendlyName ?? targetId
    const canNativeAutoSwitch = canUseNativeFleetForPreset(preset, ctx.userConfig)

    /* known-unsupported containers refuse before any load attempt: the engine's
     * own failure is honest but a dead end, and the operator deserves the why
     * plus the remedy in one toast instead of a startup-crash hunt. Unknown
     * scans pass through — never block a model on absent evidence. */
    if (preset?.radPath) {
      const sup = containerSupportCached(preset.radPath)
      if (sup && !sup.supported) {
        notify(`✕ ${friendly} cannot start here — ${sup.reason}`)
        return
      }
    }

    /* endpoint-discovered rows activate independent of any fleet/admin machinery:
     * they exist exactly when this machine cannot manage the serving side — the
     * correct universal action is chat with the model pinned, letting the endpoint
     * cold-load server-side on demand. */
    if (preset?.endpointOnly) {
      const ep = (ctx.telemetry.apiModels ?? []).find((m) => m.id === preset.modelId)
      const epState = (ep?.state ?? "").toLowerCase()
      ctx.chat.modelOverride = preset.modelId
      ctx.screen = "chat"
      notify(
        epState === "resident" || epState === "open"
          ? `Chatting with ${friendly} (through the endpoint)`
          : `Chatting with ${friendly} — cold-loading server-side, first tokens may take a minute`,
      )
      hooks?.redraw?.()
      return
    }

    if (ctx.telemetry.fleet) {
      const fm = preset ? matchFleetEntry(preset, ctx.telemetry) : undefined
      if (fm) {
        const state = fm.state.toLowerCase()
        if (state === "resident" || state === "open") {
          ctx.chat.modelOverride = ""
          ctx.screen = "chat"
          notify(`Chatting with ${friendly}`)
          hooks?.redraw?.()
          return
        }
        if (state === "loading") {
          notify(`${friendly} is still loading into VRAM...`)
          return
        }
        ctx.models.busyMessage = `Choosing ${friendly} — cold load ~1 min...`
        notify(`Choosing ${friendly} — yours alone once resident, nothing evicts it`)
        void manageFleetModel(ctx.userConfig, ctx.telemetry, fm.id, "choose").then((res) => {
          ctx.models.busyMessage = res.ok ? "" : `Choose failed: ${res.message}`
          void triggerTelemetryRefresh()
          notify(res.ok ? `${friendly} is live — pinned as your choice` : `Could not choose ${friendly}: ${res.message}`)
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
        ctx.chat.modelOverride = ""
        ctx.screen = "chat"
        notify(`Chatting with ${friendly} (already running)`)
        hooks?.redraw?.()
        return
      }
      /* Never auto-stop a server whose nature is unknown. When the API key is missing or
       * unauthorized, /admin/fleet is invisible and telemetry.fleet is null — but null means
       * "cannot see", not "single-model". Treating an unseen fleet as a single-model server
       * and stopping it to "switch" is exactly how a fleet dies from one click. A server is
       * identified when empyrean-tui started it (serverTarget) or its api answers what is loaded;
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
    notify("Testing Empyrean API...")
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
    deps.getFrame()?.copy(hermesCmd)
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
        notify(`Agent socket: ${mode} — applies on next empyrean-tui launch`)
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
    if (tab === "network") {
      if (ctx.network.subview === "vallum") return "network:vallum"
      if (ctx.network.subview === "keys") return "network:keys"
      return "network"
    }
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
      if (ctx.network.keyring.mintOpen) { ctx.network.keyring.mintOpen = false; return true }
      if (ctx.network.subview === "vallum" || ctx.network.subview === "keys") { ctx.network.subview = "access"; return true }
      return false
    }
    if (tab === "settings") {
      if (ctx.settings.advancedOpen) { ctx.settings.advancedOpen = false; return true }
      return false
    }
    return false
  }

  return {
    refreshLibrary,
    notify,
    triggerTelemetryRefresh,
    switchWorkspaceTab,
    setHubMode,
    startDownloadAndRefresh,
    autotuneModelById,
    unloadResidentFleetModel,
    launchTargetModel,
    reloadFleetAndWarm,
    startModelById,
    rebindRunningServer,
    stopActiveServer,
    persistConfig,
    applyBindModeChoice,
    cycleCtx,
    cycleKv,
    cycleBind,
    runLiveApiTest,
    copyRemoteOmh,
    toggleVisualCards,
    changeTelemetryMode,
    triggerSettingsRow,
    isTypingInInput,
    runFitPreflight,
    currentScope,
    closeInnermost,
  }
}
