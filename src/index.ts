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
import { createAppActions } from "./app-actions.ts"
import { createAppRegistry } from "./app-registry.ts"
import { createAppContext, getActiveWorkspaceTab } from "./context.ts"
import type { RadTuiAppContext, WorkspaceTabId, ScreenId } from "./context.ts"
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

export { createAppContext, getActiveWorkspaceTab } from "./context.ts"
export type { RadTuiAppContext, WorkspaceTabId, ScreenId } from "./context.ts"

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

  const actions = createAppActions(ctx, hooks, { getFrame: () => latestFrame })
  const {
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
  } = actions


  const { registry, runRegistryAction, handleGenUiAction, buildPaletteActions } =
    createAppRegistry(ctx, actions, hooks, { getFrame: () => latestFrame })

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
