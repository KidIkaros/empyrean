/* The action registry layer: the one table that drives key dispatch, footer help, and the
 * semantic mouse — plus the dispatch helpers the palette and generative-ui cards go through.
 * Extracted verbatim from createRadTuiApp; entries keep their exact text because the actions
 * bag is destructured at the top of the factory, so behavior preservation is structural.
 * keys.ts owns the semantics; this module owns the wiring of intent to behavior. */
import type { text } from "tui"
import { ActionRegistry } from "./keys.ts"
import { type RenderedAction } from "./genui/renderer.ts"
import { loadBenchScorecard } from "./system.ts"
import { runConvertPreflight, startConversion } from "./views/convert.ts"
import { loadDynamicFeed, rebuildDownloadPlan } from "./views/download.ts"
import { cycleCategoryFilter, cycleFitFilter, cycleSortMode, getHubFitRows } from "./views/hub.ts"
import { refreshLogsState } from "./views/logs.ts"
import { cycleVallumMode, getVallumCopyCommand, launchVallumPairing, toggleVallumTunnelServer } from "./views/network.ts"
import { mintKeyAction, refreshKeys, revokeKeyAction, rotateKeyAction, useKeyAsMine } from "./views/keyring.ts"
import { type PaletteAction } from "./views/palette.ts"
import type { RadTuiAppContext } from "./context.ts"
import type { RadTuiHooks, AppActionsDeps } from "./app-actions.ts"

type Actions = ReturnType<typeof import("./app-actions.ts").createAppActions>

export function createAppRegistry(
  ctx: RadTuiAppContext,
  actions: Actions,
  hooks: RadTuiHooks | undefined,
  deps: AppActionsDeps,
) {
  const {
    refreshLibrary,
    notify,
    triggerTelemetryRefresh,
    switchWorkspaceTab,
    setHubMode,
    startDownloadAndRefresh,
    autotuneModelById,
    unloadResidentFleetModel,
    startModelById,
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
    runFitPreflight,
  } = actions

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
    { id: "net-key", keys: ["k"], scope: "network", label: "keys", run: () => {
      ctx.network.subview = "keys"
      refreshKeys(ctx.network.keyring, ctx.userConfig, () => hooks?.redraw?.())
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
      deps.getFrame()?.copy(fullText)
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

    /* network: keys subview — explicit keys minted server-side; the ring's invariants do the
     * refusing and their messages surface whole. revoke is the destructive one: two-step. */
    { id: "keys-back", keys: ["k"], scope: "network:keys", label: "back",
      when: () => !ctx.network.keyring.mintOpen,
      run: () => { ctx.network.subview = "access" } },
    { id: "keys-mint", keys: ["m"], scope: "network:keys", label: "mint key",
      when: () => !ctx.network.keyring.mintOpen,
      run: () => {
        ctx.network.keyring.mintOpen = true
        ctx.network.keyring.mintScope = ctx.network.keyring.keys.length === 0 ? "operator" : "service"
      } },
    { id: "keys-rotate", keys: ["r"], scope: "network:keys", label: "rotate",
      when: () => !ctx.network.keyring.mintOpen && Boolean(ctx.network.keyring.selectedName),
      run: () => rotateKeyAction(ctx.network.keyring, ctx.userConfig, () => hooks?.redraw?.()) },
    { id: "keys-revoke", keys: ["x"], scope: "network:keys", label: "revoke",
      when: () => !ctx.network.keyring.mintOpen && Boolean(ctx.network.keyring.selectedName),
      danger: { confirm: "revoke key: press x again to confirm (any other key cancels)" },
      run: () => revokeKeyAction(ctx.network.keyring, ctx.userConfig, () => hooks?.redraw?.()) },
    { id: "keys-copy", keys: ["y"], scope: "network:keys", label: "copy key",
      when: () => Boolean(ctx.network.keyring.shownOnce),
      run: () => {
        deps.getFrame()?.copy(ctx.network.keyring.shownOnce!.plaintext)
        notify("Copied — this plaintext is never retrievable again")
      } },
    { id: "keys-use", keys: ["u"], scope: "network:keys", label: "use as my key",
      when: () => Boolean(ctx.network.keyring.shownOnce),
      run: () => {
        useKeyAsMine(ctx.network.keyring, ctx.userConfig, () => persistConfig())
        notify("This TUI now presents the new key")
        void triggerTelemetryRefresh()
      } },
    /* mint dialog internals — invoked by its buttons and trapped keys, never bound globally */
    { id: "keyring-toggle-scope", keys: ["ctrl+s"], scope: "network:keys", label: "toggle scope",
      when: () => ctx.network.keyring.mintOpen,
      run: () => {
        ctx.network.keyring.mintScope = ctx.network.keyring.mintScope === "operator" ? "service" : "operator"
      } },
    { id: "keyring-mint-go", keys: [], scope: "network:keys", label: "mint",
      when: () => ctx.network.keyring.mintOpen,
      run: () => mintKeyAction(ctx.network.keyring, ctx.userConfig, () => hooks?.redraw?.()) },
    { id: "keyring-mint-cancel", keys: [], scope: "network:keys", label: "cancel",
      when: () => ctx.network.keyring.mintOpen,
      run: () => { ctx.network.keyring.mintOpen = false } },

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
        const order = ["empyrean", "gguf", "trending"] as const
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
    { id: "test-api", category: "Action", label: "Test Live Empyrean API", run: () => { switchWorkspaceTab("network"); runLiveApiTest() } },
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


  return { registry, runRegistryAction, handleGenUiAction, buildPaletteActions }
}
