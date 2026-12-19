import { spawn } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import { select, spinner } from "tui/prompt"
import { PATHS, type RadTuiUserConfig } from "./config.ts"
import {
  buildUnifiedFitCatalog,
  detectHardwareProfile,
  filterAndSortFitRows,
  type FitCategoryFilter,
  type FitFilterMode,
  type FitSortMode,
} from "./fit.ts"
import {
  buildDownloadPlan,
  inspectHfRepo,
  runDownloadAndAutoConvert,
  searchHfModels,
} from "./hf.ts"
import {
  allowVallumPeerPin,
  fetchVallumTunnelStatus,
  findRadcoreBin,
  startVallumTunnelServer,
  stopVallumTunnelDaemon,
} from "./radcore.ts"
import {
  existsSync as fsExists,
  mkdirSync as fsMkdir,
  rmSync as fsRm,
  writeFileSync as fsWrite,
} from "node:fs"
import { basename as pathBasename, join as pathJoin } from "node:path"
import {
  buildEndpointInfo,
  buildOmhConfigSnippets,
  canUseNativeFleetForPreset,
  deriveLanSubnet,
  discoverConvertSources,
  discoverPresets,
  discoverRecipes,
  type DoctorCheck,
  formatShortVallumPin,
  generateSystemdUnit,
  loadBenchScorecard,
  manageFleetModel,
  manageTailscaleHttps,
  pollTelemetry,
  type PresetItem,
  readLogTail,
  reloadFleetApi,
  resolveBindHost,
  runDoctorChecks,
  runRadAutotune,
  testRadianceApi,
} from "./system.ts"
import { tokens, fg } from "./theme.ts"

const C = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  dim: "\x1b[2m",
  green: fg(tokens.verdant),
  yellow: fg(tokens.flare),
  red: fg(tokens.crimson),
  cyan: fg(tokens.glacial),
  ember: fg(tokens.ember),
  aegis: fg(tokens.aegis),
  stone: fg(tokens.stone),
}

function colorize(enable: boolean, code: string, s: string): string {
  return enable ? `${code}${s}${C.reset}` : s
}

export function formatHelpText(): string {
  return `empyrean-tui — Empyrean Control Center & Post-Quantum Tunnel (RX 9060 XT)

Usage:
  empyrean-tui                          Open the 6-Tab Workspace TUI (1-6 Tabs, Ctrl+K Palette, ? Help)

Server & Model Lifecycle:
  empyrean-tui start [preset]           Start Empyrean (interactive picker if preset omitted)
    --tailnet                     Bind directly to Tailscale IP (100.x.y.z) for tailnet clients
    --lan                         Bind 0.0.0.0 (reachable on LAN IP + Tailscale IP + localhost)
    --localhost                   Bind 127.0.0.1 only (private to this machine)
    --host ADDR                   Bind IP override (default from bindMode: localhost/tailnet/lan)
    --port N                      Port override (default 8098)
    --ctx N                       Context window override (default 65536)
    --kv i8|i4r|bf16              KV cache quantization override
    --api-key KEY                 Require Bearer password (passed via RADIANCE_API_KEY env)
  empyrean-tui stop [--force]           Cleanly stop Empyrean and free GPU VRAM
  empyrean-tui status [--json]          Show running state, VRAM, live /stats, Tailscale, Tunnel & URLs
  empyrean-tui test                     Run live /health, /v1/models, /stats, and 1-shot reply test

OMH (oh-my-hermes) Synergy:
  empyrean-tui omh [preset] [opts]      Start model (if needed), launch local OMH/Hermes, clean stop on exit
    --keep-alive                  Leave Empyrean running after OMH exits
    --profile PATH                Use specific HERMES_HOME (default ~/.hermes/profiles/omh-tui)
    -- <hermes-args>              Pass extra flags directly to 'hermes chat' (e.g. -- -Q -q "hi")
  empyrean-tui hermes ...               Alias for 'empyrean-tui omh'
  empyrean-tui omh-snippet              Print YAML snippets for local & second-workstation OMH config.yaml

Endpoints, Vallum PQC Tunnel & Agent Tools:
  empyrean-tui url                      Print OpenAI /v1, Anthropic /v1/messages, Dashboard /, and OMH cmds
  empyrean-tui tunnel status [--json|--full-pin|--pin-only]
                                  Show native empyrean-mesh Vallum 0x0007 identity pin, peers & tunnel status
  empyrean-tui tunnel allow <pin>       Authorize a remote workstation's vallum1:0007:... identity pin
  empyrean-tui tunnel serve [--listen 0.0.0.0:9443] [--target 127.0.0.1:8098] [--daemon]
                                  Start post-quantum encrypted reverse proxy (decaf448+sntrup761+HQC)
  empyrean-tui tunnel connect <host:port> --peer <pin> [--listen 127.0.0.1:8098]
                                  Connect a workstation to a remote Empyrean server via Vallum 0x0007
  empyrean-tui tunnel stop              Stop background Vallum PQC tunnel daemon
  empyrean-tui https enable|disable|status [--https-port 8443]
                                  Expose local :8098 over Tailscale TLS without changing port 443
  empyrean-tui proxy start|stop|status  Manage named local URL (http://radiance.localhost:1355 via portless)
  empyrean-tui mcp                      Run stdio MCP server (tui/agent) for driving a live empyrean-tui UI

Multi-Model Auto-Switch & Native Tuning:
  empyrean-tui fleet [status]           Inspect loaded/standby models, aliases, and live queues
  empyrean-tui fleet warm|unload|park <model>
                                  Pre-warm or unload a model immediately (free VRAM without exit)
  empyrean-tui fleet reload             Hot-reload fleet.yaml via POST /admin/reload without dropping clients
  empyrean-tui models [--json]          Scan local PC & SSDs for .rad containers + convertible HF/GGUF models
  empyrean-tui autotune <model.rad> [--apply] [--tune-kernels] [--target-ctx N] [--profile agent|fast|max-ctx] [--json]
                                  Run native rad-autotune on a .rad (and register for auto-switch)

Hugging Face Download, Hardware Fit & Conversion:
  empyrean-tui fit [--perfect|--runnable|--all] [--source all|rad|local|installed] [--sort score|tps|mem|params] [--search Q] [--ctx 65536] [--raw] [--json]
                                  llmfit-style hardware scoring (Auto-Tuned vs --raw) for 35+ Empyrean HF repos + local drives
  empyrean-tui search <query> [--limit N]  Search Hugging Face repos ([RAD] vs [AUTO-CONVERT])
  empyrean-tui download <org/repo>      Download via hf CLI; auto-converts non-.rad weights to .rad
    --file FILE                   Pick a specific .gguf or .rad file inside the repo
    --recipe NAME                 Override recipe file (default: auto-matched or pack-as-is)
    --ctx N                       Target context length for conversion (default 65536)
    --no-convert                  Download raw weights without converting to .rad
    --dest DIR                    Custom download folder (default USB SSD hf-downloads/)
    --dry-run                     Inspect repo format, size & conversion plan without downloading
    --force                       Download even if matching .rad already exists locally

Monitoring & Systemd Service:
  empyrean-tui watch [--once] [--interval 2] [--lines 8]
                                  Stream live GPU VRAM, /stats queue/stalls, and log tail
  empyrean-tui service <action>         install|start|stop|status|uninstall radtui-radiance.service
    --fleet                       Enable native multi-model scheduler daemon under systemd
    --preset ID                   Preset to run under systemd (default: qwen38)
    --tailnet | --lan | --localhost
    --port N                      Listen port (default: 8098)

Diagnostics & Guides:
  empyrean-tui init [--resume] [--yes]  Onboarding wizard — hardware scan, engine, models,
                                  convert/tune to your GPU, harness wiring, mesh identity,
                                  first-inference ceremony
  empyrean-tui mesh                     Pair this machine into the mesh — host or join, guided
  empyrean-tui doctor [--json]     Check empyrean-mesh, drives, VRAM/ports, Tailscale/UFW, Vallum PQC, OMH
  empyrean-tui --doctor                 Same as 'empyrean-tui doctor'
  empyrean-tui guide                    Print plain-English daily cheat sheet
  empyrean-tui --check                  Print compact JSON environment summary
  empyrean-tui --version                Print the installed empyrean-tui version
  empyrean-tui --help                   Show this help`
}

export function formatGuideText(): string {
  return `====================================================================
  Empyrean & OMH Quick Cheat Sheet (RX 9060 XT · 16 GiB VRAM)
====================================================================

1. Best Daily Models (Native Auto-Switch & Idle VRAM Unload Included)
   • qwen38    Qwen 3.8 27B + DFlash2  [★ Best for OMH & coding]
               Fits 100% in VRAM at 64K ctx · 62-82 tok/s · passes OMH 3/3
               Always pass '--reasoning medium' (empyrean-tui omh adds it automatically!)
   • gemma4    Gemma 4 E4B W4A8        [⚡ Fastest / lightest · Text + Vision]
               ~64 tok/s at 64K ctx · 10.5 GB container · ~5s cold prefill
   • qwen4-df2 Qwen 4 35B MoE DFlash2  [Large MoE, hybrid GPU + RAM]
   • qwen4     Qwen 4 35B MoE MTP      [Large MoE, hybrid GPU + RAM]

2. Everyday OMH & Multi-Model Flow
   empyrean-tui start qwen38                 Starts daemon & warms Qwen 3.8 (auto-swaps/unloads idle VRAM)
   empyrean-tui fleet status | reload        Inspect resident/standby models or hot-reload fleet.yaml
   empyrean-tui https enable                 Expose HTTPS URL via Tailscale (:8443 -> :8098)
   empyrean-tui omh qwen38                   Start Qwen 3.8 27B -> open OMH -> auto-stop on exit
   empyrean-tui omh qwen38 --keep-alive      Keep Empyrean loaded after OMH exits
   empyrean-tui stop                         Stop Empyrean manually and free GPU VRAM

3. Server Management & Live Check
   empyrean-tui start                        Pick a model interactively and start in background
   empyrean-tui status                       Check running model, GPU VRAM, and live tok/s + KV cache
   empyrean-tui watch [--once]               Live monitor: VRAM, /stats queue/stalls & log tail
   empyrean-tui test                         Verify /health, /v1/models, and measure TTFT + tok/s
   empyrean-tui url                          Print OpenAI /v1, Anthropic /v1/messages & Dashboard / URLs

4. Second Workstation OMH Setup (Home LAN / Vallum PQC 0x0007 / Tailscale)
   a) Open Tab [2] Access (or press Ctrl+K) -> pick Home LAN or Vallum PQC
   b) For post-quantum tunnel: empyrean-tui tunnel serve --daemon  (client: empyrean-tui tunnel connect <ip>:9443 --peer <pin>)
   c) Export RADIANCE_API_KEY="your-secret" (never stored in YAML!)
   d) Print exact remote commands & YAML config:
      empyrean-tui url
      empyrean-tui omh-snippet

5. Named Local URL (portless), Service & Health Check
   empyrean-tui proxy start                  Expose http://radiance.localhost:1355/v1 (no port hunting)
   empyrean-tui service install              Install optional user systemd unit (radtui-radiance.service)
   empyrean-tui doctor                       Diagnose drives, competing ports (8097/8099), UFW, OMH

6. Download, Hardware Fit & Native Auto-Tuning (llmfit + PC/SSD Scan)
   empyrean-tui fit                          Score 35+ official Empyrean HF repos + local models for your RX 9060 XT
   empyrean-tui models                       Scan PC & mounted SSDs for all .rad & convertible models
   empyrean-tui autotune <model.rad> --apply Generate optimal YAML, update fleet.yaml & hot-reload
   empyrean-tui search "qwen4"               Search Hugging Face dynamically ([RAD] vs [AUTO-CONVERT])
   empyrean-tui download org/model           Pull via hf CLI -> auto-converts -> autotunes cleanly`
}

function runScriptCommand(cmd: string, args: string[], envOverrides?: Record<string, string | undefined>): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, {
      env: { ...process.env, ...(envOverrides ?? {}) },
      stdio: "inherit",
    })
    child.on("close", (code) => resolve(code ?? 1))
    child.on("error", () => resolve(1))
  })
}

function captureStartScript(
  args: string[],
  onLine: (line: string) => void,
): Promise<{ code: number; lines: string[] }> {
  return new Promise((resolve) => {
    const lines: string[] = []
    const child = spawn("bash", args, { stdio: ["ignore", "pipe", "pipe"] })
    const pump = (buf: Buffer) => {
      for (const l of buf.toString("utf8").split("\n")) {
        const clean = l.trim()
        if (clean) {
          lines.push(clean)
          onLine(clean)
        }
      }
    }
    child.stdout?.on("data", pump)
    child.stderr?.on("data", pump)
    child.on("close", (code) => resolve({ code: code ?? 1, lines }))
    child.on("error", (err) => {
      lines.push(String(err))
      resolve({ code: 1, lines })
    })
  })
}

async function pickPresetInteractive(presets: PresetItem[], message: string): Promise<string | null> {
  const items = presets.slice(0, 10).map((p) => ({
    value: p.id,
    label: `${p.friendlyName} (${p.badge})`,
    description: p.tagline,
  }))
  if (items.length === 0) return "qwen38"
  return select({
    message,
    items,
    defaultValue: presets[0]?.id ?? "qwen38",
  })
}

export async function cmdDoctor(cfg: RadTuiUserConfig, asJson: boolean): Promise<number> {
  const tel = await pollTelemetry(cfg.port, cfg.apiKey, cfg.vallum.binPath, cfg.portlessName)
  const checks: DoctorCheck[] = await runDoctorChecks(cfg, tel)
  const hasFail = checks.some((c) => c.status === "fail")

  if (asJson) {
    console.log(JSON.stringify({ ok: !hasFail, checks }, null, 2))
    return hasFail ? 1 : 0
  }

  const useColor = Boolean(process.stdout.isTTY)
  console.log(colorize(useColor, C.bold, "Empyrean Diagnostics (empyrean-tui doctor)\n"))
  for (const ch of checks) {
    const badge =
      ch.status === "pass"
        ? colorize(useColor, C.green, "✓ PASS")
        : ch.status === "warn"
          ? colorize(useColor, C.yellow, "⚠ WARN")
          : colorize(useColor, C.red, "✗ FAIL")
    console.log(`${badge}  ${colorize(useColor, C.bold, ch.category.padEnd(28))} ${ch.summary}`)
    if (ch.fixHint) {
      console.log(`        ${colorize(useColor, C.dim, `Fix: ${ch.fixHint}`)}`)
    }
  }
  const passN = checks.filter((c) => c.status === "pass").length
  const warnN = checks.filter((c) => c.status === "warn").length
  const failN = checks.filter((c) => c.status === "fail").length
  console.log(`\nSummary: ${passN} pass, ${warnN} warn, ${failN} fail`)
  return hasFail ? 1 : 0
}

export async function cmdStatus(cfg: RadTuiUserConfig, asJson: boolean, fullPin = false): Promise<number> {
  const tel = await pollTelemetry(cfg.port, cfg.apiKey, cfg.vallum.binPath, cfg.portlessName)
  const info = buildEndpointInfo(cfg, tel)
  if (asJson) {
    const outTel = fullPin
      ? tel
      : {
          ...tel,
          tunnelPublicLine: formatShortVallumPin(tel.tunnelPublicLine),
          tunnelPublicPinTruncated: Boolean(tel.tunnelPublicLine && tel.tunnelPublicLine.length > 44),
        }
    console.log(JSON.stringify({ telemetry: outTel, endpoints: info }, null, 2))
    return 0
  }

  const usedGB = (tel.vramUsedBytes / 1024 ** 3).toFixed(2)
  const totalGB = (tel.vramTotalBytes / 1024 ** 3).toFixed(2)
  console.log(`Server      : ${tel.apiReady ? "READY" : tel.serverRunning ? "STARTING" : "STOPPED"}${tel.serverPid ? ` (PID ${tel.serverPid})` : ""}`)
  if (tel.serverRunning) {
    console.log(`Target      : ${tel.loadedModelId || tel.serverTarget}`)
    const listenLabel =
      tel.serverHost === "0.0.0.0" || tel.serverHost === "::"
        ? `${info.host}:${tel.serverPort} (all interfaces)`
        : `${tel.serverHost}:${tel.serverPort}`
    console.log(`Listen      : ${listenLabel}`)
  }
  console.log(`GPU VRAM    : ${usedGB} / ${totalGB} GB (${(tel.vramRatio * 100).toFixed(0)}%)`)
  if (tel.fleet) {
    const fleetLine = tel.fleet.models
      .map((m) => `${m.id}[${m.state}${m.inFlight > 0 ? `:${m.inFlight}` : ""}]`)
      .join(", ")
    console.log(`Fleet (${tel.fleet.models.length})   : ${fleetLine}`)
  }
  if (tel.liveStats) {
    const s = tel.liveStats
    console.log(
      `Live /stats : decode ${s.decodeTps.toFixed(1)} tok/s · prefill ${s.prefillTps.toFixed(0)} tok/s · KV ${(s.kvUtil * 100).toFixed(0)}% (${s.kvTokensUsed}/${s.kvTokensTotal}) · prefix hit ${(s.prefixHitRate * 100).toFixed(0)}% · draft ${(s.draftAccept * 100).toFixed(0)}% · reqs ${s.totalRequests}`,
    )
  }
  console.log(`OpenAI API  : ${info.openAiBaseUrl}`)
  if (info.httpsTailnetBaseUrl) {
    console.log(`HTTPS Tail  : ${info.httpsTailnetBaseUrl}`)
  }
  if (tel.serverRunning && (tel.serverHost === "0.0.0.0" || tel.serverHost === "::")) {
    if (tel.lanIp && tel.lanIp !== "127.0.0.1") console.log(`LAN API     : http://${tel.lanIp}:${info.port}/v1`)
    if (tel.tailscaleOnline && tel.tailscaleIp) console.log(`Tailnet API : http://${tel.tailscaleIp}:${info.port}/v1`)
  }
  console.log(`Anthropic   : ${info.anthropicMessagesUrl}`)
  console.log(`Dashboard   : ${info.dashboardUrl}`)
  if (info.portlessBaseUrl) {
    console.log(`Portless    : ${info.portlessBaseUrl}`)
  }
  console.log(`Tailscale   : ${tel.tailscaleOnline ? `${tel.tailscaleHost} (${tel.tailscaleIp})` : "offline"}`)
  if (tel.tunnelPublicLine || findRadcoreBin()) {
    console.log(
      `Vallum PQC  : ${tel.tunnelRunning ? `RUNNING (${tel.tunnelListenAddr} -> ${tel.tunnelTargetAddr})` : "standby"} · ${tel.tunnelSuite || "0x0007"} · ${tel.tunnelAuthorizedPeers ?? 0} peer(s)`,
    )
  }
  if (info.bindWarning) {
    console.log(`Note        : ${info.bindWarning}`)
  }
  return 0
}

export async function cmdUrl(cfg: RadTuiUserConfig): Promise<number> {
  const tel = await pollTelemetry(cfg.port, cfg.apiKey, cfg.vallum.binPath, cfg.portlessName)
  const info = buildEndpointInfo(cfg, tel)
  console.log("Empyrean API Endpoints:")
  if (info.bindWarning) {
    console.log(`  ⚠ Reachability    : ${info.bindWarning}`)
  }
  console.log(`  OpenAI Base URL   : ${info.openAiBaseUrl}`)
  if (info.httpsTailnetBaseUrl) {
    console.log(`  HTTPS Tailnet URL : ${info.httpsTailnetBaseUrl}`)
  }
  if (tel.serverRunning && (tel.serverHost === "0.0.0.0" || tel.serverHost === "::")) {
    if (tel.lanIp && tel.lanIp !== "127.0.0.1") console.log(`  LAN Base URL      : http://${tel.lanIp}:${info.port}/v1`)
    if (tel.tailscaleOnline && tel.tailscaleIp) console.log(`  Tailscale Base    : http://${tel.tailscaleIp}:${info.port}/v1`)
  }
  if (info.portlessBaseUrl) {
    console.log(`  Portless URL      : ${info.portlessBaseUrl}`)
  }
  console.log(`  Anthropic Base    : ${info.anthropicBaseUrl}  (/v1/messages -> ${info.anthropicMessagesUrl})`)
  console.log(`  Web Dashboard     : ${info.dashboardUrl}`)
  console.log(`  Active Model ID   : ${info.modelId}`)
  console.log(`  Auth Header       : ${info.apiKey ? "Authorization: Bearer $RADIANCE_API_KEY" : "None (local only)"}`)
  console.log("\nLocal OMH / Hermes command:")
  console.log(`  ${info.localOmhCmd}`)
  console.log("\nSecond Workstation OMH / Hermes command:")
  console.log(`  ${info.remoteOmhCmd}`)
  console.log("\nQuick curl check:")
  console.log(`  ${info.curlCmd}`)
  return 0
}

export async function cmdTest(cfg: RadTuiUserConfig): Promise<number> {
  const tel = await pollTelemetry(cfg.port, cfg.apiKey, cfg.vallum.binPath, cfg.portlessName)
  if (!tel.serverRunning && !tel.healthOk) {
    console.error(`Empyrean does not appear to be running on port ${cfg.port}. Start it with: empyrean-tui start qwen38`)
    return 1
  }
  const spin = process.stdout.isTTY ? spinner({ message: "Testing /health, /v1/models, /stats, and live inference..." }) : null
  const res = await testRadianceApi(cfg, tel)
  if (res.ok) {
    spin?.stop(`API test passed (${res.modelId})`)
    console.log(`  /health           : ${res.healthOk ? "OK" : "FAIL"}`)
    console.log(`  /v1/models        : ${res.modelsOk ? `OK (${res.modelId})` : `FAIL (${res.statusCode})`}`)
    console.log(`  /stats            : ${res.statsOk ? "OK" : "unavailable"}`)
    console.log(`  1-shot inference  : TTFT ${Math.round(res.ttftMs)} ms · ${res.tokPerSec.toFixed(1)} tok/s · ${res.tokens} tokens`)
    console.log(`  Reply preview     : ${JSON.stringify(res.replyPreview)}`)
    return 0
  }
  spin?.fail(`API test failed: ${res.error}`)
  if (!spin) {
    console.error(`API test failed: ${res.error}`)
  }
  return 1
}

export async function cmdStart(cfg: RadTuiUserConfig, args: string[]): Promise<number> {
  let target = ""
  let bindModeOverride: "tailnet" | "lan" | "localhost" | "" = ""
  let singleMode = false
  const extraFlags: string[] = []
  let i = 0
  while (i < args.length) {
    const a = args[i]!
    if (a === "--tailnet") {
      bindModeOverride = "tailnet"
      i++
      continue
    }
    if (a === "--lan") {
      bindModeOverride = "lan"
      i++
      continue
    }
    if (a === "--localhost") {
      bindModeOverride = "localhost"
      i++
      continue
    }
    if (a === "--single") {
      singleMode = true
      i++
      continue
    }
    if (a.startsWith("--")) {
      extraFlags.push(a)
      if (args[i + 1] && !args[i + 1]!.startsWith("--")) {
        extraFlags.push(args[i + 1]!)
        i += 2
        continue
      }
      i++
    } else if (!target) {
      target = a
      i++
    } else {
      extraFlags.push(a)
      i++
    }
  }

  const tel = await pollTelemetry(cfg.port, cfg.apiKey, cfg.vallum.binPath, cfg.portlessName)
  if (bindModeOverride === "tailnet" && !tel.tailscaleIp) {
    console.error("Cannot bind --tailnet: Tailscale is offline or has no IP. Run 'tailscale up' or use '--lan'.")
    return 1
  }
  const presets = discoverPresets()
  if (!target) {
    if (process.stdin.isTTY && process.stdout.isTTY) {
      const picked = await pickPresetInteractive(presets, "Choose an Empyrean model to start:")
      if (!picked) {
        console.log("Cancelled.")
        return 1
      }
      target = picked
    } else {
      target = "qwen38"
    }
  }

  const pickedPreset = presets.find(
    (p) => p.id === target || p.fleetId === target || p.fleetAliases?.includes(target) || p.radPath === target,
  )
  const useNativeScheduler =
    target !== "fleet" && canUseNativeFleetForPreset(pickedPreset, cfg, extraFlags, singleMode)

  if (useNativeScheduler && tel.serverRunning && tel.fleet && pickedPreset?.fleetId) {
    const res = await manageFleetModel(cfg, tel, pickedPreset.fleetId, "load")
    if (res.ok) {
      console.log(`✔ Switched active model to ${pickedPreset.friendlyName} (${pickedPreset.fleetId})`)
      return 0
    }
  }

  const rawLaunchTarget =
    !useNativeScheduler &&
    pickedPreset?.sourceType === "rad" &&
    pickedPreset.radPath &&
    !["qwen38", "gemma4", "qwen4", "qwen4-df2", "fleet"].includes(pickedPreset.id)
      ? pickedPreset.radPath
      : target
  const launchTarget = useNativeScheduler ? "fleet" : rawLaunchTarget
  const scriptArgs = [PATHS.serveScript, "start", launchTarget]
  if (!extraFlags.includes("--host")) {
    const chosenBind = bindModeOverride || cfg.bindMode
    scriptArgs.push("--host", resolveBindHost(chosenBind, tel))
  }
  if (!extraFlags.includes("--port")) {
    scriptArgs.push("--port", String(cfg.port))
  }
  if (!useNativeScheduler && launchTarget !== "fleet") {
    if (!extraFlags.includes("--ctx") && cfg.ctxOverride && cfg.ctxOverride > 0) {
      scriptArgs.push("--ctx", String(cfg.ctxOverride))
    }
    if (!extraFlags.includes("--kv") && cfg.kvOverride) {
      scriptArgs.push("--kv", cfg.kvOverride)
    }
  }
  if (!extraFlags.includes("--api-key") && cfg.apiKey.trim()) {
    scriptArgs.push("--api-key", cfg.apiKey.trim())
  }
  scriptArgs.push(...extraFlags)

  const spin = process.stdout.isTTY
    ? spinner({ message: useNativeScheduler ? `Starting Empyrean & warming ${pickedPreset?.friendlyName ?? target}...` : `Starting Empyrean (${target})...` })
    : null
  const { code, lines } = await captureStartScript(scriptArgs, (line) => {
    if (spin) {
      spin.update(line.slice(0, 78))
    } else {
      console.log(line)
    }
  })

  if (code !== 0) {
    spin?.fail(`Failed to start ${target}`)
    if (spin) {
      for (const l of lines.slice(-15)) console.error(l)
    }
    return code
  }

  if (useNativeScheduler && pickedPreset?.fleetId) {
    const preWarmTel = await pollTelemetry(cfg.port, cfg.apiKey, cfg.vallum.binPath, cfg.portlessName)
    const warmRes = await manageFleetModel(cfg, preWarmTel, pickedPreset.fleetId, "load")
    if (!warmRes.ok) {
      spin?.fail(`Daemon started, but warming ${pickedPreset.friendlyName} failed: ${warmRes.message}`)
      return 1
    }
  }

  spin?.stop(`Empyrean (${pickedPreset?.friendlyName ?? target}) is ready!`)
  const postTel = await pollTelemetry(cfg.port, cfg.apiKey, cfg.vallum.binPath, cfg.portlessName)
  const info = buildEndpointInfo(cfg, postTel)
  console.log(`  OpenAI Base URL  : ${info.openAiBaseUrl}`)
  if (postTel.serverHost === "0.0.0.0" || postTel.serverHost === "::") {
    if (postTel.lanIp && postTel.lanIp !== "127.0.0.1") {
      console.log(`  LAN Base URL     : http://${postTel.lanIp}:${info.port}/v1`)
    }
    if (postTel.tailscaleOnline && postTel.tailscaleIp) {
      console.log(`  Tailnet Base URL : http://${postTel.tailscaleIp}:${info.port}/v1`)
    }
  }
  console.log(`  Anthropic URL    : ${info.anthropicMessagesUrl}`)
  console.log(`  Web Dashboard    : ${info.dashboardUrl}`)
  if (info.isRemoteReachable) {
    console.log(`  Hermes setup URL : ${info.openAiBaseUrl}`)
    const fwRule =
      cfg.bindMode === "lan"
        ? `sudo ufw allow from ${deriveLanSubnet(postTel.lanIp)} to any port ${info.port} proto tcp`
        : `sudo ufw allow in on tailscale0 to any port ${info.port} proto tcp`
    console.log(`  Firewall hint    : if remote times out, run '${fwRule}'`)
  }
  console.log(`  Run OMH now      : empyrean-tui omh`)
  console.log(`  Stop cleanly     : empyrean-tui stop`)
  return 0
}

export async function cmdStop(args: string[]): Promise<number> {
  const force = args.includes("--force")
  return runScriptCommand("bash", [PATHS.serveScript, "stop", ...(force ? ["--force"] : [])])
}

export async function cmdOmh(cfg: RadTuiUserConfig, args: string[]): Promise<number> {
  let target = ""
  let keepAlive = false
  let profileDir = cfg.omhProfileDir || PATHS.omhProfileDir
  const hermesExtra: string[] = []

  const dashDash = args.indexOf("--")
  const head = dashDash === -1 ? args : args.slice(0, dashDash)
  if (dashDash !== -1) {
    hermesExtra.push(...args.slice(dashDash + 1))
  }

  for (let i = 0; i < head.length; i++) {
    const a = head[i]!
    if (a === "--keep-alive") {
      keepAlive = true
    } else if (a === "--profile" && head[i + 1]) {
      profileDir = head[++i]!
    } else if (!a.startsWith("-") && !target) {
      target = a
    } else {
      hermesExtra.push(a)
    }
  }

  const initialTel = await pollTelemetry(cfg.port, cfg.apiKey, cfg.vallum.binPath, cfg.portlessName)
  const wasAlreadyRunning = initialTel.serverRunning && initialTel.apiReady

  if (!wasAlreadyRunning) {
    if (!target) {
      if (process.stdin.isTTY && process.stdout.isTTY) {
        const picked = await pickPresetInteractive(discoverPresets(), "Choose which model to serve for OMH:")
        if (!picked) {
          console.log("Cancelled.")
          return 1
        }
        target = picked
      } else {
        target = "qwen38"
      }
    }
    const startRc = await cmdStart(cfg, [target])
    if (startRc !== 0) return startRc
  } else if (target) {
    console.log(`Using already-running Empyrean (${initialTel.loadedModelId || initialTel.serverTarget}).`)
  }

  const activeTel = await pollTelemetry(cfg.port, cfg.apiKey, cfg.vallum.binPath, cfg.portlessName)
  const info = buildEndpointInfo(cfg, activeTel)
  const hermesHome = existsSync(profileDir) ? profileDir : PATHS.hermesHomeDefault

  const hermesArgs = [
    "chat",
    "--provider",
    "custom",
    "--base-url",
    info.localBaseUrl,
    "--api-key",
    info.apiKey || "local",
    "-m",
    info.modelId,
  ]
  if (info.reasoningFlag && !hermesExtra.includes("--reasoning")) {
    hermesArgs.push("--reasoning", "medium")
  }
  hermesArgs.push(...hermesExtra)

  console.log(`\nLaunching Hermes (HERMES_HOME=${hermesHome}) against ${info.modelId}...`)
  if (info.reasoningFlag) {
    console.log(`(Auto-set --reasoning medium for ${info.modelId} compatibility with omh-tui)\n`)
  }

  let cleaned = false
  const cleanup = async () => {
    if (cleaned || wasAlreadyRunning || keepAlive) return
    cleaned = true
    console.log("\nStopping Empyrean to free GPU VRAM...")
    await cmdStop([])
  }

  const sigHandler = () => {
    void cleanup().then(() => process.exit(130))
  }
  process.once("SIGINT", sigHandler)
  process.once("SIGTERM", sigHandler)

  const rc = await runScriptCommand("hermes", hermesArgs, { HERMES_HOME: hermesHome })
  process.off("SIGINT", sigHandler)
  process.off("SIGTERM", sigHandler)

  if (!wasAlreadyRunning && !keepAlive) {
    await cleanup()
  } else {
    console.log("\nRadiance left running in background (stop anytime with 'empyrean-tui stop').")
  }
  return rc
}

export async function cmdProxy(cfg: RadTuiUserConfig, args: string[]): Promise<number> {
  if (!existsSync(PATHS.portlessBin)) {
    console.error("portless is not installed. Run 'npm install portless' in radiance-tui.")
    return 1
  }
  const sub = args[0] || "status"
  const name = cfg.portlessName || "empyrean"
  if (sub === "start") {
    const startRc = await runScriptCommand(PATHS.portlessBin, ["proxy", "start", "-p", "1355", "--no-tls"])
    if (startRc !== 0) return startRc
    const tel = await pollTelemetry(cfg.port, cfg.apiKey, cfg.vallum.binPath, cfg.portlessName)
    const targetPort = tel.serverRunning && tel.serverPort > 0 ? tel.serverPort : cfg.port
    const aliasArgs = ["alias", name, String(targetPort), "--force"]
    if (tel.serverRunning && tel.serverHost !== "127.0.0.1" && tel.serverHost !== "0.0.0.0" && tel.serverHost !== "::") {
      aliasArgs.push("--upstream", `http://${tel.serverHost}:${targetPort}`)
    }
    const aliasRc = await runScriptCommand(PATHS.portlessBin, aliasArgs)
    if (aliasRc === 0) {
      const upstream =
        tel.serverRunning && tel.serverHost !== "0.0.0.0" && tel.serverHost !== "::" ? tel.serverHost : "127.0.0.1"
      console.log(`Named local URL active: http://${name}.localhost:1355/v1 -> ${upstream}:${targetPort}`)
    }
    return aliasRc
  }
  if (sub === "stop") {
    await runScriptCommand(PATHS.portlessBin, ["alias", "--remove", name])
    return runScriptCommand(PATHS.portlessBin, ["proxy", "stop"])
  }
  return runScriptCommand(PATHS.portlessBin, ["list"])
}

export async function cmdSearch(args: string[]): Promise<number> {
  let limit = 12
  const parts: string[] = []
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!
    if (a === "--limit" && args[i + 1]) {
      limit = Math.max(1, Number(args[++i]) || 12)
    } else if (!a.startsWith("-")) {
      parts.push(a)
    }
  }
  const query = parts.join(" ").trim()
  try {
    const hits = await searchHfModels(query, limit)
    if (hits.length === 0) {
      console.log(query ? `No Hugging Face models found for "${query}".` : "No models returned.")
      return 0
    }
    console.log(query ? `Hugging Face matches for "${query}":\n` : "Top Hugging Face models:\n")
    for (const h of hits) {
      const badge =
        h.formatHint === "rad" || h.isRadiance
          ? "[RAD]         "
          : h.formatHint === "gguf"
            ? "[GGUF · raw]  "
            : "[HF->RAD]     "
      console.log(`  ${badge}  ${h.id.padEnd(48)}  ♥ ${String(h.likes).padStart(4)}  ↓ ${h.downloads}`)
    }
    console.log("\nDownload & auto-convert with:  empyrean-tui download <repo-id>")
    return 0
  } catch (err) {
    console.error(`HF search failed: ${String(err)}`)
    return 1
  }
}

export async function cmdDownload(cfg: RadTuiUserConfig, args: string[]): Promise<number> {
  let repoId = ""
  let fileFlag = ""
  let recipeFlag = ""
  let maxCtx = cfg.ctxOverride || 65536
  let autoConvert = cfg.autoConvertDownloads
  let destRoot = cfg.hfDownloadDir || PATHS.defaultHfDownloadDir
  let dryRun = false
  let force = false

  for (let i = 0; i < args.length; i++) {
    const a = args[i]!
    if (a === "--file" && args[i + 1]) {
      fileFlag = args[++i]!
    } else if (a === "--recipe" && args[i + 1]) {
      recipeFlag = args[++i]!
    } else if (a === "--ctx" && args[i + 1]) {
      maxCtx = Math.max(1024, Number(args[++i]) || 65536)
    } else if (a === "--dest" && args[i + 1]) {
      destRoot = args[++i]!
    } else if (a === "--no-convert") {
      autoConvert = false
    } else if (a === "--dry-run") {
      dryRun = true
    } else if (a === "--force") {
      force = true
    } else if (!a.startsWith("-") && !repoId) {
      repoId = a
    }
  }

  if (!repoId) {
    console.error("Usage: empyrean-tui download <org/repo> [--file FILE] [--recipe NAME] [--ctx N] [--no-convert] [--dest DIR] [--dry-run]")
    return 1
  }

  const recipes = discoverRecipes()
  const spin = process.stdout.isTTY ? spinner({ message: `Inspecting ${repoId} via hf CLI...` }) : null
  let ins
  try {
    ins = await inspectHfRepo(repoId, recipes)
    spin?.stop(`Inspected ${ins.repoId}: ${ins.format.toUpperCase()}`)
  } catch (err) {
    spin?.fail(`Could not inspect ${repoId}`)
    console.error(String(err))
    return 1
  }

  const selectable = ins.format === "rad" ? ins.radFiles : ins.format === "gguf" ? ins.ggufFiles : []
  let chosenFile = fileFlag
  if (!chosenFile && selectable.length > 1) {
    if (process.stdin.isTTY && process.stdout.isTTY && !dryRun) {
      const picked = await select({
        message: `Select ${ins.format === "rad" ? ".rad container" : ".gguf quant"} to download:`,
        items: selectable.map((f) => ({ value: f, label: f })),
        defaultValue: ins.suggestedFile || selectable[0],
      })
      if (!picked) {
        console.log("Cancelled.")
        return 1
      }
      chosenFile = picked
    } else {
      chosenFile = ins.suggestedFile || selectable[0] || ""
    }
  }

  const plan = buildDownloadPlan(
    ins,
    {
      selectedFile: chosenFile,
      destRoot,
      recipeName: recipeFlag || undefined,
      maxCtx,
      autoConvert,
    },
    recipes,
  )

  const sizeGb = ins.estimatedBytes > 0 ? `${(ins.estimatedBytes / 1024 ** 3).toFixed(2)} GB` : "unknown"
  console.log(`Repository   : ${ins.repoId} (size: ${sizeGb}${ins.gated ? ", gated" : ""})`)
  console.log(`Format Check : ${ins.formatSummary}`)
  if (plan.selectedFile) {
    console.log(`Selected File: ${plan.selectedFile}`)
  }
  if (ins.format === "rad") {
    console.log(`Auto-Convert : Not needed (already Empyrean .rad)`)
    console.log(`Output Path  : ${plan.outputRadPath}`)
  } else if (plan.autoConvert) {
    console.log(`Auto-Convert : YES (${plan.recipeName}, ${Math.round(plan.maxCtx / 1024)}K ctx)`)
    console.log(`Raw Cache    : ${plan.downloadDir}`)
    console.log(`Output .rad  : ${plan.outputRadPath}`)
  } else {
    console.log(`Auto-Convert : Disabled (--no-convert)`)
    console.log(`Download Dir : ${plan.downloadDir}`)
  }

  if (ins.format === "unknown") {
    console.error("Cannot proceed: no .rad, .safetensors, or .gguf files found in repo.")
    return 1
  }

  if (!force) {
    const outBase = pathBasename(plan.outputRadPath).toLowerCase()
    const repoLeaf = ins.repoId.split("/")[1]?.toLowerCase() ?? ""
    const existing = discoverPresets().find((p) => {
      if (!p.radPath || p.id === "fleet") return false
      const b = pathBasename(p.radPath).toLowerCase()
      return b === outBase || (repoLeaf.length > 0 && pathBasename(p.radPath, ".rad").toLowerCase() === repoLeaf)
    })
    if (existing) {
      console.log(`\nAlready installed: ${existing.friendlyName} (${existing.radPath})`)
      console.log(`Serve directly with: empyrean-tui start ${existing.id}`)
      console.log("Pass --force to download anyway.")
      return 0
    }
  }

  return new Promise((resolve) => {
    runDownloadAndAutoConvert(plan, {
      dryRun,
      cfg,
      onPhase: (phase) => console.log(`\n==> ${phase}`),
      onOutput: (line) => console.log(line),
      onDone: (res) => {
        console.log(`\n${res.ok ? "✔" : "✖"} ${res.message}`)
        if (res.ok && res.finalRadPath && !dryRun) {
          console.log(`  Serve now with:  empyrean-tui start ${res.finalRadPath}`)
        }
        resolve(res.code)
      },
    })
  })
}

async function renderWatchSnapshot(cfg: RadTuiUserConfig, tailLines: number, clearScreen: boolean): Promise<void> {
  const tel = await pollTelemetry(cfg.port, cfg.apiKey, cfg.vallum.binPath, cfg.portlessName)
  const lines: string[] = []
  const now = new Date().toLocaleTimeString()
  const usedGB = (tel.vramUsedBytes / 1024 ** 3).toFixed(2)
  const totalGB = (tel.vramTotalBytes / 1024 ** 3).toFixed(2)
  lines.push(`Empyrean Live Monitor (${now})`)
  lines.push(
    `Server : ${tel.apiReady ? "READY" : tel.serverRunning ? "STARTING" : "STOPPED"}${tel.serverPid ? ` (PID ${tel.serverPid})` : ""} · ${tel.loadedModelId || tel.serverTarget || "none"} · ${tel.serverHost}:${tel.serverPort}`,
  )
  lines.push(`VRAM   : ${usedGB} / ${totalGB} GB (${(tel.vramRatio * 100).toFixed(0)}%)`)
  if (tel.fleet) {
    const fleetLine = tel.fleet.models
      .map((m) => `${m.id}[${m.state}${m.inFlight > 0 ? `:${m.inFlight}` : ""}]`)
      .join(", ")
    lines.push(`Fleet  : ${fleetLine}`)
  }

  if (tel.liveStats) {
    const s = tel.liveStats
    lines.push(
      `Speed  : decode ${s.decodeTps.toFixed(1)} tok/s · prefill ${s.prefillTps.toFixed(0)} tok/s · KV ${(s.kvUtil * 100).toFixed(0)}% (${s.kvTokensUsed}/${s.kvTokensTotal}) · prefix ${(s.prefixHitRate * 100).toFixed(0)}% · draft ${(s.draftAccept * 100).toFixed(0)}%`,
    )
    lines.push(
      `Queue  : active ${s.running} · waiting ${s.waiting} · total ${s.totalRequests} · ckpt_full ${s.ckptEvictionsStoreFull} (cut ${s.hitCutTokens} tok)`,
    )
    if (s.stallAlert) {
      lines.push(`⚠ ALERT: ${s.stallAlert}`)
    }
    for (const q of s.requests.slice(0, 6)) {
      lines.push(
        `  req #${q.id} [${q.state}] prompt=${q.prompt} out=${q.output}/${q.max} age=${q.ageS.toFixed(1)}s ttft=${q.ttftS.toFixed(2)}s tps=${q.tps.toFixed(1)}`,
      )
    }
  } else {
    lines.push("Stats  : /stats unavailable (server stopped or auth required)")
  }

  if (tailLines > 0) {
    const tail = readLogTail(tailLines)
    lines.push("")
    lines.push(`Recent Log (${tail.length} lines):`)
    for (const l of tail) lines.push(`  ${l}`)
  }

  if (clearScreen && process.stdout.isTTY) {
    process.stdout.write("\x1b[2J\x1b[H")
  }
  console.log(lines.join("\n"))
}

export async function cmdWatch(cfg: RadTuiUserConfig, args: string[]): Promise<number> {
  let once = false
  let intervalSec = 2
  let tailLines = 8

  for (let i = 0; i < args.length; i++) {
    const a = args[i]!
    if (a === "--once" || a === "-1") once = true
    else if (a === "--interval" && args[i + 1]) intervalSec = Number(args[++i])
    else if (a.startsWith("--interval=")) intervalSec = Number(a.slice("--interval=".length))
    else if (a === "--lines" && args[i + 1]) tailLines = Number(args[++i])
    else if (a.startsWith("--lines=")) tailLines = Number(a.slice("--lines=".length))
  }
  if (!Number.isFinite(intervalSec) || intervalSec < 0.5) intervalSec = 0.5
  if (intervalSec > 60) intervalSec = 60
  if (!Number.isFinite(tailLines) || tailLines < 0) tailLines = 0
  if (tailLines > 40) tailLines = 40

  await renderWatchSnapshot(cfg, tailLines, false)
  if (once) return 0

  let stopping = false
  const onStop = () => {
    stopping = true
  }
  process.once("SIGINT", onStop)
  process.once("SIGTERM", onStop)
  try {
    while (!stopping) {
      await new Promise((r) => setTimeout(r, Math.round(intervalSec * 1000)))
      if (stopping) break
      await renderWatchSnapshot(cfg, tailLines, true)
    }
  } finally {
    process.off("SIGINT", onStop)
    process.off("SIGTERM", onStop)
  }
  return 0
}

export async function cmdService(cfg: RadTuiUserConfig, args: string[]): Promise<number> {
  const unitName = "radtui-radiance.service"
  const unitPath = pathJoin(PATHS.systemdUserDir, unitName)
  const sub = args[0] && !args[0].startsWith("-") ? args[0] : "status"

  let preset = "qwen38"
  let bindFlag = cfg.bindMode === "tailnet" ? "--tailnet" : cfg.bindMode === "lan" ? "--lan" : "--localhost"
  let explicitBind = false
  let port = cfg.port || 8098
  let dryRun = false

  for (let i = 1; i < args.length; i++) {
    const a = args[i]!
    if (a === "--fleet") {
      preset = "fleet"
      if (!explicitBind) bindFlag = "--localhost"
    } else if (a === "--preset" && args[i + 1]) preset = args[++i]!
    else if (a.startsWith("--preset=")) preset = a.slice("--preset=".length)
    else if (a === "--tailnet") {
      bindFlag = "--tailnet"
      explicitBind = true
    } else if (a === "--lan") {
      bindFlag = "--lan"
      explicitBind = true
    } else if (a === "--localhost") {
      bindFlag = "--localhost"
      explicitBind = true
    } else if (a === "--port" && args[i + 1]) port = Number(args[++i]) || port
    else if (a.startsWith("--port=")) port = Number(a.slice("--port=".length)) || port
    else if (a === "--dry-run") dryRun = true
  }

  if (sub === "install") {
    const unitContent = generateSystemdUnit({ preset, bindFlag, port })
    if (dryRun) {
      console.log(`# Target: ${unitPath}\n${unitContent}`)
      return 0
    }
    fsMkdir(PATHS.systemdUserDir, { recursive: true })
    fsWrite(unitPath, unitContent, "utf8")
    console.log(`Installed ${unitPath} (${preset}, ${bindFlag}, port ${port})`)
    const reload = await runScriptCommand("systemctl", ["--user", "daemon-reload"])
    if (reload !== 0) return reload
    const enable = await runScriptCommand("systemctl", ["--user", "enable", unitName])
    if (enable !== 0) return enable
    console.log(`Enabled ${unitName}. Start when ready with: empyrean-tui service start`)
    console.log(
      `Optional API key: printf 'RADIANCE_API_KEY=your-secret\\n' > ${PATHS.envFile} && chmod 600 ${PATHS.envFile}`,
    )
    return 0
  }

  if (sub === "start") {
    if (!fsExists(unitPath)) {
      console.error(`Service unit not installed (${unitPath}). Run: empyrean-tui service install`)
      return 1
    }
    return runScriptCommand("systemctl", ["--user", "start", unitName])
  }

  if (sub === "stop") {
    return runScriptCommand("systemctl", ["--user", "stop", unitName])
  }

  if (sub === "status") {
    if (!fsExists(unitPath)) {
      console.log(`Service unit not installed (${unitPath}). Run 'empyrean-tui service install' to set it up.`)
      return 1
    }
    return runScriptCommand("systemctl", ["--user", "status", unitName, "--no-pager"])
  }

  if (sub === "uninstall" || sub === "remove") {
    await runScriptCommand("systemctl", ["--user", "stop", unitName])
    await runScriptCommand("systemctl", ["--user", "disable", unitName])
    if (fsExists(unitPath)) {
      fsRm(unitPath, { force: true })
      console.log(`Removed ${unitPath}`)
    }
    return runScriptCommand("systemctl", ["--user", "daemon-reload"])
  }

  console.error(
    "Usage: empyrean-tui service install|start|stop|status|uninstall [--fleet] [--preset id] [--tailnet|--lan|--localhost] [--port N]",
  )
  return 1
}

export async function cmdFleet(cfg: RadTuiUserConfig, args: string[]): Promise<number> {
  const sub = args[0] && !args[0].startsWith("-") ? args[0] : "status"
  const tel = await pollTelemetry(cfg.port, cfg.apiKey, cfg.vallum.binPath, cfg.portlessName)
  if (!tel.healthOk && !tel.serverRunning) {
    console.error(`Empyrean does not appear to be running on port ${cfg.port}. Start Empyrean with: empyrean-tui start qwen38`)
    return 1
  }

  if (sub === "reload") {
    const res = await reloadFleetApi(cfg, tel)
    if (res.ok) {
      console.log(`✔ Fleet hot-reloaded (${res.message})`)
      return 0
    }
    console.error(`✖ Reload failed (HTTP ${res.status}): ${res.message}`)
    return 1
  }

  if (sub === "warm" || sub === "load" || sub === "unload" || sub === "evict" || sub === "park") {
    const targetArg = args[1]
    if (!targetArg) {
      console.error(`Usage: empyrean-tui fleet ${sub} <model-id-or-alias>`)
      return 1
    }
    const matched = tel.fleet?.models.find((m) => m.id === targetArg || m.aliases.includes(targetArg))
    const modelId = matched?.id ?? targetArg
    const action: "load" | "unload" | "park" =
      sub === "warm" || sub === "load" ? "load" : sub === "park" ? "park" : "unload"
    console.log(`${action === "load" ? "Warming" : action === "park" ? "Parking" : "Unloading"} ${modelId}...`)
    const res = await manageFleetModel(cfg, tel, modelId, action)
    if (res.ok) {
      console.log(`✔ ${res.message}`)
      return 0
    }
    console.error(`✖ Fleet ${action} failed (HTTP ${res.status}): ${res.message}`)
    return 1
  }

  if (sub === "status") {
    if (!tel.fleet) {
      console.log("Server is running in single-model mode (or /admin/fleet is unavailable).")
      if (tel.loadedModelId) console.log(`  Active model: ${tel.loadedModelId}`)
      return 0
    }
    console.log(`Empyrean Fleet (version ${tel.fleet.version || "?"}, uptime ${Math.round(tel.fleet.uptimeS)}s):`)
    for (const m of tel.fleet.models) {
      const aliasStr = m.aliases.length > 0 ? ` · aliases: ${m.aliases.join(", ")}` : ""
      const phaseStr = m.loadPhase ? ` · phase: ${m.loadPhase}` : ""
      console.log(
        `  ${m.id.padEnd(26)} state=${m.state.padEnd(8)} in_flight=${m.inFlight} waiting=${m.waiting}${phaseStr}${aliasStr}`,
      )
    }
    return 0
  }

  console.error("Usage: empyrean-tui fleet [status|warm <model>|unload <model>|park <model>|reload]")
  return 1
}

export async function cmdHttps(cfg: RadTuiUserConfig, args: string[]): Promise<number> {
  const subRaw = args[0] && !args[0].startsWith("-") ? args[0] : "status"
  const action: "enable" | "disable" | "status" =
    subRaw === "enable" || subRaw === "on"
      ? "enable"
      : subRaw === "disable" || subRaw === "off"
        ? "disable"
        : "status"

  let httpsPort = cfg.tailscaleHttpsPort || 8443
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!
    if (a === "--https-port" && args[i + 1]) httpsPort = Number(args[++i]) || httpsPort
    else if (a.startsWith("--https-port=")) httpsPort = Number(a.slice("--https-port=".length)) || httpsPort
  }

  const res = await manageTailscaleHttps(action, cfg.port || 8098, httpsPort)
  if (!res.ok) {
    console.error(`✖ tailscale serve ${action} failed:\n${res.output}`)
    if (res.output.toLowerCase().includes("operator") || res.output.toLowerCase().includes("access denied")) {
      console.error(`\nOne-time permission setup:\n  sudo tailscale set --operator=$USER`)
    }
    return 1
  }
  if (action === "enable") {
    console.log(`✔ Tailscale HTTPS active: ${res.url ? `${res.url}/v1` : `port ${httpsPort} -> 127.0.0.1:${cfg.port || 8098}`}`)
  } else if (action === "disable") {
    console.log(`✔ Disabled Tailscale HTTPS on port ${httpsPort} (existing ports untouched)`)
  } else {
    console.log(res.url ? `Active HTTPS Tailnet URL: ${res.url}/v1` : `No Tailscale HTTPS proxy mapped to local port ${cfg.port || 8098}`)
    if (res.output) console.log(res.output)
  }
  return 0
}

export async function cmdModels(cfg: RadTuiUserConfig, args: string[]): Promise<number> {
  const asJson = args.includes("--json")
  const presets = discoverPresets()
  const recipes = discoverRecipes()
  const convertSources = discoverConvertSources(recipes)
  const tel = await pollTelemetry(cfg.port, cfg.apiKey, cfg.vallum.binPath, cfg.portlessName)
  const radItems = presets.filter((p) => p.id !== "fleet")

  const compatSources = convertSources.filter((s) => s.compatible !== false)
  const incompatCount = convertSources.length - compatSources.length
  if (asJson) {
    console.log(
      JSON.stringify(
        {
          radModels: radItems,
          convertibleCount: compatSources.length,
          incompatibleCount: incompatCount,
          convertibleModels: compatSources.slice(0, 25),
          fleetActive: Boolean(tel.fleet),
          fleetModels: tel.fleet?.models ?? [],
        },
        null,
        2,
      ),
    )
    return 0
  }

  console.log(`Discovered .rad Models (${radItems.length}) across PC & mounted SSDs:`)
  for (const p of radItems) {
    const fm = tel.fleet?.models.find(
      (m) => (p.fleetId && m.id === p.fleetId) || m.id === p.modelId || m.aliases.includes(p.id),
    )
    const fleetTag = fm
      ? `fleet=${fm.state}`
      : p.inFleet
        ? "in fleet.yaml"
        : "unregistered (.rad)"
    const sizeStr = p.sizeGiB !== null ? `${p.sizeGiB.toFixed(1)} GB` : "?"
    console.log(
      `  ${p.friendlyName.padEnd(32)} ${sizeStr.padStart(7)}  ${(p.driveLabel || "local").padEnd(16)} ${fleetTag}`,
    )
    if (p.radPath) {
      console.log(`    ${p.radPath}`)
    }
  }
  console.log(`\nConvertible HF/GGUF models on drives: ${compatSources.length} ready (${incompatCount} unsupported hidden · run 'empyrean-tui' -> Convert)`)
  return 0
}

export async function cmdAutotune(cfg: RadTuiUserConfig, args: string[]): Promise<number> {
  if (!fsExists(PATHS.radAutotuneBin)) {
    console.error(`rad-autotune binary not found at ${PATHS.radAutotuneBin}`)
    return 1
  }
  let targetArg = ""
  let targetCtx = cfg.ctxOverride ?? 65536
  let profile: "agent" | "fast" | "max-ctx" = "agent"
  let apply = false
  let tuneKernels = false
  let asJson = false

  for (let i = 0; i < args.length; i++) {
    const a = args[i]!
    if (a === "--apply") apply = true
    else if (a === "--tune-kernels") tuneKernels = true
    else if (a === "--json") asJson = true
    else if (a === "--target-ctx" && args[i + 1]) targetCtx = Number(args[++i]) || targetCtx
    else if (a.startsWith("--target-ctx=")) targetCtx = Number(a.slice("--target-ctx=".length)) || targetCtx
    else if (a === "--profile" && args[i + 1]) {
      const p = args[++i]!
      if (p === "agent" || p === "fast" || p === "max-ctx") profile = p
    } else if (!a.startsWith("-") && !targetArg) {
      targetArg = a
    }
  }

  if (!targetArg) {
    console.error("Usage: empyrean-tui autotune <model.rad|preset-id> [--apply] [--tune-kernels] [--target-ctx N] [--profile agent|fast|max-ctx] [--json]")
    return 1
  }

  let radPath = targetArg
  if (!fsExists(radPath)) {
    const presets = discoverPresets()
    const low = targetArg.toLowerCase()
    const matched = presets.find(
      (p) => p.radPath && (p.id.toLowerCase() === low || p.friendlyName.toLowerCase().includes(low) || p.radPath.toLowerCase().includes(low)),
    )
    if (matched?.radPath) radPath = matched.radPath
  }
  if (!fsExists(radPath)) {
    console.error(`Could not find .rad file for '${targetArg}'`)
    return 1
  }

  return new Promise((resolve) => {
    runRadAutotune(
      radPath,
      { targetCtx, profile, fleetYaml: apply ? PATHS.fleetYaml : "", apply, tuneKernels, json: asJson },
      (line) => console.log(line),
      (res) => {
        if (res.ok && apply && !asJson) {
          void pollTelemetry(cfg.port, cfg.apiKey, cfg.vallum.binPath, cfg.portlessName)
            .then((tel) => (tel.apiReady && tel.fleet ? reloadFleetApi(cfg, tel) : null))
            .then((r) => {
              if (r?.ok) console.log(`✔ Hot-reloaded fleet.yaml (${r.message})`)
              resolve(res.code)
            })
            .catch(() => resolve(res.code))
          return
        }
        resolve(res.code)
      },
    )
  })
}

export async function cmdFit(cfg: RadTuiUserConfig, args: string[]): Promise<number> {
  let fitFilter: FitFilterMode = "runnable"
  let sortMode: FitSortMode = "score"
  let categoryFilter: FitCategoryFilter = "all"
  let targetCtx = cfg.ctxOverride ?? 65536
  let searchQuery = ""
  let asJson = false
  let showIncompat = false
  let tunedMode = true

  for (let i = 0; i < args.length; i++) {
    const a = args[i]!
    if (a === "--perfect") fitFilter = "perfect"
    else if (a === "--good") fitFilter = "good+"
    else if (a === "--runnable") fitFilter = "runnable"
    else if (a === "--raw" || a === "--untuned") tunedMode = false
    else if (a === "--all") {
      fitFilter = "all"
      showIncompat = true
    } else if (a === "--json") asJson = true
    else if (a === "--sort" && args[i + 1]) {
      const s = args[++i]! as FitSortMode
      if (["score", "tps", "mem", "params", "name"].includes(s)) sortMode = s
    } else if (a === "--source" && args[i + 1]) {
      const c = args[++i]!
      if (c === "rad" || c === "hf") categoryFilter = "rad-hf"
      else if (c === "local" || c === "convert") categoryFilter = "local-convert"
      else if (c === "installed") categoryFilter = "installed"
      else if (["all", "rad-hf", "local-convert", "coding", "moe", "multimodal"].includes(c)) {
        categoryFilter = c as FitCategoryFilter
      }
    } else if (a === "--search" && args[i + 1]) {
      searchQuery = args[++i]!
    } else if (a === "--ctx" && args[i + 1]) {
      targetCtx = Math.max(4096, Number(args[++i]) || 65536)
    } else if (!a.startsWith("-") && !searchQuery) {
      searchQuery = a
    }
  }

  const tel = await pollTelemetry(cfg.port, cfg.apiKey, cfg.vallum.binPath, cfg.portlessName)
  const hw = detectHardwareProfile(tel)
  const presets = discoverPresets()
  const recipes = discoverRecipes()
  const convertSources = discoverConvertSources(recipes)
  const scorecard = loadBenchScorecard()

  const catalog = buildUnifiedFitCatalog({
    hw,
    presets,
    convertSources,
    recipes,
    scorecard,
    targetCtx,
    tunedMode,
  })
  const rows = filterAndSortFitRows(catalog, {
    fitFilter,
    sortMode,
    categoryFilter,
    showIncompatible: showIncompat,
    query: searchQuery,
  })

  if (asJson) {
    console.log(JSON.stringify({ hardware: hw, targetCtx, tunedMode, count: rows.length, models: rows }, null, 2))
    return 0
  }

  console.log(
    `Hardware: ${hw.gpuName} (${hw.vramTotalGiB.toFixed(1)} GB VRAM @ ${hw.gpuBwGBs} GB/s · ${hw.ramTotalGiB.toFixed(1)} GB RAM · ${hw.cpuCores} threads)`,
  )
  console.log(
    `Showing ${rows.length} model(s) [fit=${fitFilter}, source=${categoryFilter}, sort=${sortMode}, ctx=${Math.round(targetCtx / 1024)}K, mode=${tunedMode ? "auto-tuned" : "untuned-raw"}]\n`,
  )
  console.log(
    `${"✓".padEnd(2)} ${"Model".padEnd(36)} ${"Params".padStart(9)} ${"Format".padEnd(11)} ${"Score".padStart(5)} ${"Fit".padEnd(9)} ${"Mode".padEnd(9)} ${"Mem".padStart(6)} ${"tok/s".padStart(6)} ${"Lift".padStart(12)}  Source`,
  )
  console.log("-".repeat(130))
  for (const r of rows) {
    const chk = r.installed ? "✓" : r.compatible ? " " : "✗"
    const scoreStr = r.compatible ? r.score.toFixed(1).padStart(5) : "  —  "
    const tpsStr = r.estTps > 0 ? `${r.estTps.toFixed(0)}/s`.padStart(6) : "—".padStart(6)
    const memStr = `${r.estMemGiB.toFixed(1)}G`.padStart(6)
    const liftStr = r.compatible
      ? `${r.scoreDelta >= 0 ? "+" : ""}${r.scoreDelta.toFixed(1)}/-${r.vramSavedGiB.toFixed(1)}G`.padStart(12)
      : "—".padStart(12)
    console.log(
      `${chk.padEnd(2)} ${r.name.slice(0, 35).padEnd(36)} ${r.paramsLabel.padStart(9)} ${r.format.slice(0, 10).padEnd(11)} ${scoreStr} ${r.fitLevel.padEnd(9)} ${r.runMode.slice(0, 9).padEnd(9)} ${memStr} ${tpsStr} ${liftStr}  ${r.sourceLabel}`,
    )
  }
  const topTuned = rows.find((r) => r.compatible && r.appliedTechniques.length > 0)
  if (topTuned) {
    console.log(`\nTop levers (${topTuned.name}): ${topTuned.appliedTechniques.join(", ")}`)
  }
  return 0
}

export async function cmdTunnel(cfg: RadTuiUserConfig, args: string[]): Promise<number> {
  const radcoreBin = findRadcoreBin()
  const sub = args[0] && !args[0].startsWith("-") ? args[0] : "status"

  if (sub === "status") {
    const st = await fetchVallumTunnelStatus()
    if (!st) {
      console.error("Native empyrean-mesh binary not found. Build with: cargo build --release --manifest-path radcore/Cargo.toml")
      return 1
    }
    if (args.includes("--pin-only")) {
      console.log(st.public_line)
      return 0
    }
    const fullPin = args.includes("--full-pin")
    if (args.includes("--json")) {
      const out = fullPin
        ? st
        : {
            ...st,
            public_line: formatShortVallumPin(st.public_line),
            public_pin_truncated: st.public_line.length > 44,
          }
      console.log(JSON.stringify(out, null, 2))
      return 0
    }
    console.log(`Suite            : ${st.suite}`)
    console.log(`Identity File    : ${st.identity_path}`)
    console.log(`Public Pin       : ${fullPin ? st.public_line : `${formatShortVallumPin(st.public_line)} (pass --full-pin or --pin-only)`}`)
    console.log(`Peers File       : ${st.peers_file} (${st.authorized_peer_count} authorized)`)
    console.log(`Tunnel Daemon    : ${st.running ? `RUNNING (${st.active_mode} ${st.listen_addr} -> ${st.target_addr})` : "standby"}`)
    return 0
  }

  if (sub === "allow") {
    const pin = args[1] ?? ""
    if (!pin) {
      console.error("Usage: empyrean-tui tunnel allow <vallum1:0007:...>")
      return 1
    }
    const res = await allowVallumPeerPin(pin)
    console.log(res.message)
    return res.ok ? 0 : 1
  }

  if (sub === "stop") {
    const res = await stopVallumTunnelDaemon()
    console.log(res.message)
    return res.ok ? 0 : 1
  }

  if (sub === "serve" && args.includes("--daemon")) {
    const targetPort = cfg.port || 8098
    let listenAddr = "0.0.0.0:9443"
    let targetAddr = `127.0.0.1:${targetPort}`
    for (let i = 1; i < args.length; i++) {
      if (args[i] === "--listen" && args[i + 1]) listenAddr = args[++i]!
      else if (args[i] === "--target" && args[i + 1]) targetAddr = args[++i]!
    }
    const res = startVallumTunnelServer({ listenAddr, targetAddr })
    console.log(res.message)
    return res.ok ? 0 : 1
  }

  if ((sub === "serve" || sub === "connect") && radcoreBin) {
    return runScriptCommand(radcoreBin, ["tunnel", ...args])
  }

  console.error(
    "Usage: empyrean-tui tunnel [status [--json] | allow <pin> | serve [--listen 0.0.0.0:9443] [--target 127.0.0.1:8098] [--daemon] | connect <host:port> --peer <pin> [--listen 127.0.0.1:8098] | stop]",
  )
  return 1
}

export async function dispatchCliSubcommand(
  args: string[],
  cfg: RadTuiUserConfig,
): Promise<{ handled: boolean; exitCode: number }> {
  const cmd = args[0]
  if (!cmd) return { handled: false, exitCode: 0 }

  if (cmd === "--help" || cmd === "-h" || cmd === "help") {
    console.log(formatHelpText())
    return { handled: true, exitCode: 0 }
  }
  if (cmd === "--version" || cmd === "-v" || cmd === "version") {
    console.log(`empyrean-tui ${readPkgVersion()}`)
    return { handled: true, exitCode: 0 }
  }
  if (cmd === "guide") {
    console.log(formatGuideText())
    return { handled: true, exitCode: 0 }
  }
  if (cmd === "doctor" || cmd === "--doctor") {
    const code = await cmdDoctor(cfg, args.includes("--json"))
    return { handled: true, exitCode: code }
  }
  if (cmd === "init") {
    const { runWizard } = await import("./init/wizard.ts")
    const code = await runWizard({
      resume: args.includes("--resume"),
      yes: args.includes("--yes") || args.includes("-y"),
      repoRoot: PATHS.radianceRoot,
      statePath: process.env.RADTUI_INIT_STATE || undefined,
    })
    return { handled: true, exitCode: code }
  }
  if (cmd === "mesh") {
    const { runMeshStandalone } = await import("./init/wizard.ts")
    const code = await runMeshStandalone(PATHS.radianceRoot)
    return { handled: true, exitCode: code }
  }
  if (cmd === "status") {
    const code = await cmdStatus(cfg, args.includes("--json"), args.includes("--full-pin"))
    return { handled: true, exitCode: code }
  }
  if (cmd === "url") {
    const code = await cmdUrl(cfg)
    return { handled: true, exitCode: code }
  }
  if (cmd === "fit") {
    const code = await cmdFit(cfg, args.slice(1))
    return { handled: true, exitCode: code }
  }
  if (cmd === "tunnel") {
    const code = await cmdTunnel(cfg, args.slice(1))
    return { handled: true, exitCode: code }
  }
  if (cmd === "test") {
    const code = await cmdTest(cfg)
    return { handled: true, exitCode: code }
  }
  if (cmd === "start") {
    const code = await cmdStart(cfg, args.slice(1))
    return { handled: true, exitCode: code }
  }
  if (cmd === "stop") {
    const code = await cmdStop(args.slice(1))
    return { handled: true, exitCode: code }
  }
  if (cmd === "omh" || cmd === "hermes") {
    const code = await cmdOmh(cfg, args.slice(1))
    return { handled: true, exitCode: code }
  }
  if (cmd === "omh-snippet") {
    const tel = await pollTelemetry(cfg.port, cfg.apiKey, cfg.vallum.binPath, cfg.portlessName)
    const { localYaml, remoteYaml, notes } = buildOmhConfigSnippets(cfg, tel)
    console.log("# === Local OMH (~/.hermes/profiles/omh-tui/config.yaml) ===")
    console.log(localYaml)
    console.log("\n# === Second Workstation OMH ===")
    console.log(remoteYaml)
    console.log("\nNotes:")
    for (const n of notes) console.log(`  - ${n}`)
    return { handled: true, exitCode: 0 }
  }
  if (cmd === "proxy") {
    const code = await cmdProxy(cfg, args.slice(1))
    return { handled: true, exitCode: code }
  }
  if (cmd === "search") {
    const code = await cmdSearch(args.slice(1))
    return { handled: true, exitCode: code }
  }
  if (cmd === "download" || cmd === "pull" || cmd === "hf") {
    const code = await cmdDownload(cfg, args.slice(1))
    return { handled: true, exitCode: code }
  }
  if (cmd === "watch") {
    const code = await cmdWatch(cfg, args.slice(1))
    return { handled: true, exitCode: code }
  }
  if (cmd === "service") {
    const code = await cmdService(cfg, args.slice(1))
    return { handled: true, exitCode: code }
  }
  if (cmd === "fleet") {
    const code = await cmdFleet(cfg, args.slice(1))
    return { handled: true, exitCode: code }
  }
  if (cmd === "https") {
    const code = await cmdHttps(cfg, args.slice(1))
    return { handled: true, exitCode: code }
  }
  if (cmd === "models") {
    const code = await cmdModels(cfg, args.slice(1))
    return { handled: true, exitCode: code }
  }
  if (cmd === "autotune") {
    const code = await cmdAutotune(cfg, args.slice(1))
    return { handled: true, exitCode: code }
  }
  if (cmd === "--check") {
    const presets = discoverPresets()
    const tel = await pollTelemetry(cfg.port, cfg.apiKey, cfg.vallum.binPath, cfg.portlessName)
    console.log(
      JSON.stringify(
        {
          serveScriptExists: existsSync(PATHS.serveScript),
          radConvertExists: existsSync(PATHS.radConvertBin),
          portlessExists: existsSync(PATHS.portlessBin),
          omhProfileExists: existsSync(PATHS.omhProfileDir),
          presetsCount: presets.length,
          presets: presets.map((p) => p.id),
          tailscaleOnline: tel.tailscaleOnline,
          tailscaleIp: tel.tailscaleIp,
          portlessUrl: tel.portlessUrl,
          vallumAvailable: tel.vallumAvailable,
        },
        null,
        2,
      ),
    )
    return { handled: true, exitCode: 0 }
  }

  return { handled: false, exitCode: 0 }
}

function readPkgVersion(): string {
  try {
    const pkg = JSON.parse(readFileSync(pathJoin(PATHS.appRoot, "package.json"), "utf8")) as {
      version?: string
    }
    if (typeof pkg.version === "string" && pkg.version.length > 0) return pkg.version
  } catch {
    // package.json missing or malformed — fall through to the fallback below
  }
  return "0.0.0"
}
