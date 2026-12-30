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
import { renderAppFrame, getLatestFrame } from "./views/frame.ts"
import { createEarlyInput } from "./early-input.ts"
import { createKeyHandler } from "./app-keys.ts"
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
  mergeTelemetrySnapshot,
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

import { tokens } from "./theme.ts"

export { createAppContext, getActiveWorkspaceTab } from "./context.ts"
export type { RadTuiAppContext, WorkspaceTabId, ScreenId } from "./context.ts"

export const EMPYREAN_THEME: Theme = {
  ...defaultTheme,
  primary: { fg: tokens.ember, bold: true },
  info: { fg: tokens.glacial },
  success: { fg: tokens.verdant, bold: true },
  warning: { fg: tokens.flare },
  destructive: { fg: tokens.crimson, bold: true },
  border: { fg: "#52525b" },
  focusBorder: { fg: tokens.ember, bold: true },
  highlight: { fg: "#18181b", bg: tokens.ember, bold: true },
  selected: { fg: "#f4f4f5", bold: true },
  active: { fg: tokens.ember, bold: true },
  code: { fg: tokens.glacial },
  /* aegis is reserved for cryptographic surface — pins, handshakes, tunnel state —
   * and enters views through tokens.aegis directly, never as a generic theme role. */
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

  const actions = createAppActions(ctx, hooks, { getFrame: getLatestFrame })
  const shell = createAppRegistry(ctx, actions, hooks, { getFrame: getLatestFrame })

  const view = (frame: Frame) => renderAppFrame(frame, ctx, actions, shell, hooks)

  const keys = createKeyHandler(ctx, actions, shell, hooks)

  return {
    theme: EMPYREAN_THEME,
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
    name: "empyrean",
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
  if (args.length === 0) {
    const res = await dispatchCliSubcommand(["studio"], userConfig)
    if (res.exitCode !== 0) process.exitCode = res.exitCode
    return
  }
  if (args[0] !== "--legacy-tui") {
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

  /* Capture keys before the startup scans run: creating the context reads drives, logs
   * and presets for seconds, and a key typed then must not vanish in terminal line mode. */
  const earlyInput = createEarlyInput(process.stdin)
  earlyInput.start()
  let ctx: RadTuiAppContext
  try {
    ctx = createAppContext()
  } catch (err) {
    earlyInput.restore()
    throw err
  }
  let appRef: ReturnType<typeof runApp> | null = null
  const opts = createRadTuiApp(ctx, {
    redraw: () => appRef?.redraw(),
    stop: () => appRef?.stop(),
  })
  /* "off" never opens the socket at all; "readonly" still serves snapshots but the
   * allow gate above denies every act step */
  try {
    appRef = runApp(
      {
        ...opts,
        input: earlyInput,
        agent: (userConfigForAgent.agentAccess ?? "full") === "off" ? undefined : agent,
      },
    )
  } catch (err) {
    earlyInput.restore()
    throw err
  }
  earlyInput.flush()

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
        mergeTelemetrySnapshot(ctx, radcorePayloadToTelemetry(payload, ctx.telemetry, portlessCached))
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
        mergeTelemetrySnapshot(ctx, snap)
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
  if (watcher !== null) (watcher as { stop: () => void }).stop()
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
