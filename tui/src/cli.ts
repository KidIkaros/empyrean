import { spawn } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import { select, spinner } from "tui/prompt"
import { PATHS, type RadTuiUserConfig } from "./config.ts"
import { runConnectCommand } from "./connect.ts"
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
  assessFleetUnit,
  buildEndpointInfo,
  buildOmhConfigSnippets,
  canUseNativeFleetForPreset,
  captureFleetUnitShow,
  deriveLanSubnet,
  discoverConvertSources,
  discoverPresets,
  discoverRecipes,
  type DoctorCheck,
  fetchAccessPosture,
  formatAuthTeaching,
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
  resolveFleetModelTarget,
  runDoctorChecks,
  runRadAutotune,
  testRadianceApi,
} from "./system.ts"
import { tokens, fg } from "./theme.ts"
import {
  buildLiveSnapshotBlock,
  formatPromptList,
  loadDriverPrompts,
  resolveDriverPrompt,
} from "./prompts.ts"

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
  return `empyrean — Empyrean Studio & fleet CLI (RX 9060 XT)

Usage:
  empyrean                              Open Empyrean Studio (the one unified control surface)
  empyrean studio                       Ensure fleet is running and open Empyrean Studio app window

Everyday lifecycle — systemd-owned, keyless on trusted networks:
  empyrean start                        Bring the fleet up cold (models load on demand, unpinned)
  empyrean stop                         Graceful stop — prefix cache saved, VRAM released
  empyrean restart                      Cache-saving stop + supervised start
  empyrean status [--json]              Running state, residents, VRAM, live stats, URLs
  empyrean doctor [--json]              Diagnose engine, drives, ports, mesh, memory posture
  empyrean logs [-f]                    View empyrean-fleet service logs
  empyrean watch [--once] [--lines N]   Live fleet watch: residents, VRAM, stats, log tail

Dynamic models (no forced pinning):
  empyrean models                       Scan drives for .rad containers and convertible weights
  empyrean load <model-id>              Load a model dynamically (unpinned — swaps cleanly)
  empyrean unload <model-id>            Unload a model and free its VRAM
  empyrean fleet status|reload          Inspect fleet state or hot-reload fleet.yaml
  empyrean fleet choose <model-id>      Atomic switch: pin your choice, retire the rest gracefully

Hub, conversion & tuning:
  empyrean add <repo|path>              Pre-flight physics -> install/convert -> measured tune
  empyrean add <repo|path> --plan-only  Honest fit, Dense-vs-MoE & speed advice before downloading
  empyrean tune <model>                 Real measured auto-tune (rad-tune + A/B hillclimb + smell test)
  empyrean tune --all [--dry-run]       Audit or batch-retune all fleet models (incl. ctx-expand)
  empyrean tune <model> --fast          Instant static estimate (no GPU benchmark)
  empyrean autotune <model.rad>         rad-autotune into fleet.yaml (static, no GPU cycles)
  empyrean audit <model>                Security audit (garak agent pack or built-in quick probes)
  empyrean evolve profile -m <rad>      Profile slowest libr4d HIP ops via rad-kbench
  empyrean evolve run -m <rad> ...      Evolve one gfx1200 HIP kernel in an isolated worktree
  empyrean search <query>               Search Hugging Face ([RAD] vs [AUTO-CONVERT])
  empyrean pull <org/repo>              Download and convert to .rad
  empyrean convert [--list-recipes|...] Convert checkpoints to .rad via rad-convert
  empyrean fit [--json] [--raw]         Hardware-fit scoring for HF repos and local drives

Harness, AI driver & remote access:
  empyrean prompt [topic] [--live]      Print AI driver prompts (setup/install/convert/tune/operate)
  empyrean url                          OpenAI /v1, Anthropic, Tailscale & Studio URLs
  empyrean connect <url> [--local-aux]  Wire Hermes/OMH & clear stale context caches
  empyrean omh [opts]                   Launch Hermes against the fleet
  empyrean tunnel status|serve|connect  Optional mesh tunnel controls
  empyrean telemetry [report|on|off|note|export|clear]  Local alpha-tester telemetry
  empyrean init [--resume] [--yes]     Guided onboarding wizard (resumable; --yes non-interactive)
  empyrean setup [--json] [--wire] [--apply] [--dry-run]  Onboarding, recommendations & harness wiring
  empyrean --legacy-tui                 Open the legacy terminal UI (deprecated)
  empyrean --version                    Version`
}

export function formatGuideText(): string {
  return `====================================================================
  Empyrean daily cheat sheet — the canonical era (RX 9060 XT)
====================================================================

1. The fleet is infrastructure now
   empyrean init                       Guided onboarding wizard (resumable: --resume)
   empyrean start | stop | restart     Lifecycle — systemd-owned, self-healing
   empyrean status                     Residents, VRAM, queues, tunnel — the truth at a glance
   empyrean doctor                     When something smells wrong, start here
   journalctl --user -u empyrean-fleet -f   The live deep view

2. Your models — canonical ids & dynamic loading
   empyrean models                       Scan drives for .rad containers and convertible weights
   empyrean fleet choose <model-id>      THE model switch: pin your choice, retire the rest
   empyrean load <model-id>              Load a model dynamically (swaps cleanly, no forced pin)
   empyrean unload <model-id>            Unload a model and free its VRAM
   The fleet publishes canonical model ids only — requests name the exact id
   (list them with: curl http://127.0.0.1:8098/v1/models). There are no role aliases.

3. Defaults that prevent surprises
   • defaults.ttl: 0 — models stay warm until you unload or swap them.
   • qwen4-35b-a3b-disciplined-i4r is backed for full 128K context (131072) with prefix caching.
   • Cross-project server-side memory augmentation is off so OMH manages project memory cleanly.

4. Making models & driving Empyrean with AI
   empyrean add <repo|path> | tune <model> | audit <model> | autotune <model.rad>
                                  Find, pull, convert, tune, and audit — or use Hub in Studio
   empyrean convert --list-recipes | <rad-convert args>
                                  Inspect stock recipes or convert checkpoints to .rad
   empyrean prompt [driver|setup|install|convert|tune|operate] [--live]
                                  Ready-to-paste prompts so any AI can drive Empyrean safely

5. Harness & remote machines (one-command pairing)
   empyrean url                        Endpoint wiring info
   empyrean connect http://<host>:8098 [--model ID] [--local-aux]
                                       Pairs Hermes/OMH and clears stale context caches
   On another workstation without empyrean installed:
     curl -fsSL http://<host>.local:8098/connect.sh | bash

6. Your phone is a client already — zero setup
   On the home wifi, open http://<host>.local:8098/dashboard in the phone browser:
   the full control plane, no key, no app. Inference works the same way — any
   OpenAI-compatible chat app pointed at http://<host>.local:8098/v1 just works.
   (The trusted-subnet posture is operator-adjudicated: anyone on the wifi is you.)
`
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

/** The fleet is systemd-owned (empyrean-fleet.service, 2026-12-20): the CLI's lifecycle verbs
 * are the operator's thin surface over that ownership, never a parallel control plane. The
 * systemctl binary is env-overridable for the test stub plane — same fleet-killer discipline
 * as the serve script seam. */
function systemctlFleet(args: string[]): Promise<number> {
  return runScriptCommand(PATHS.systemctlBin, ["--user", ...args, PATHS.fleetUnit])
}

function captureCommand(cmd: string, args: string[]): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] })
    let out = ""
    child.stdout?.on("data", (b: Buffer) => { out += b.toString("utf8") })
    child.stderr?.on("data", (b: Buffer) => { out += b.toString("utf8") })
    child.on("close", (code) => resolve({ code: code ?? 1, out }))
    child.on("error", () => resolve({ code: 1, out }))
  })
}

/* `empyrean prompt` — the AI driver prompt pack printed on demand. The canonical text lives
 * once in docs/AI-PROMPTS.md (the web/copy-paste document); this command parses those exact
 * fenced prompt blocks so the CLI can never drift away from the document. `--live` attaches a
 * read-only hardware/fleet snapshot — never keys, tokens, or prompt contents. */
async function cmdPrompt(cfg: RadTuiUserConfig, args: string[]): Promise<number> {
  const asJson = args.includes("--json")
  const withLive = args.includes("--live")
  const topicArg = args.find((a) => !a.startsWith("-")) ?? ""

  const prompts = loadDriverPrompts()
  if (prompts.length === 0) {
    console.error(`Could not read the AI driver prompt pack at ${PATHS.appRoot}/../docs/AI-PROMPTS.md`)
    return 1
  }

  const liveBlock = withLive ? await buildLiveSnapshotBlock(cfg) : ""
  const attachLive = (text: string) => (liveBlock ? `${text}\n${liveBlock}` : text)

  if (!topicArg && !asJson) {
    console.log(formatPromptList(prompts))
    return 0
  }

  if (asJson) {
    const payload = {
      source: "docs/AI-PROMPTS.md",
      topics: prompts.map((p) => ({
        id: p.id,
        title: p.title,
        summary: p.summary,
        aliases: p.aliases,
        prompt: attachLive(p.prompt),
      })),
    }
    console.log(JSON.stringify(payload, null, 2))
    return 0
  }

  if (topicArg.toLowerCase() === "all") {
    console.log(
      prompts
        .map((p) => `# ${p.title} (\`${p.id}\`)\n\n${attachLive(p.prompt)}`)
        .join("\n\n---\n\n"),
    )
    return 0
  }

  const resolved = resolveDriverPrompt(prompts, topicArg)
  if (!resolved) {
    console.error(`Unknown prompt topic: '${topicArg}'.`)
    console.log(formatPromptList(prompts))
    return 1
  }
  console.log(attachLive(resolved.prompt))
  return 0
}

/* `empyrean convert` — conversion pipeline access: forwards straight to the real rad-convert
 * binary so users and AI agents get the engine's own exact flags, plus `--list-recipes` to
 * inspect the stock recipes in engine/data/recipes without guessing names. */
async function cmdConvert(args: string[]): Promise<number> {
  if (args.includes("--list-recipes") || args.includes("list-recipes")) {
    const recipes = discoverRecipes()
    if (recipes.length === 0) {
      console.error(`No .recipe files found under ${PATHS.recipesDir}`)
      return 1
    }
    console.log(`Stock conversion recipes (${recipes.length}) — read headers before converting:`)
    for (const recipe of recipes) {
      const summary = recipe.summary ? ` — ${recipe.summary}` : ""
      const flags: string[] = []
      if (recipe.requiresCalib) flags.push("calibrated")
      if (recipe.requiresImatrix) flags.push("imatrix")
      const tag = flags.length > 0 ? ` [${flags.join(", ")}]` : ""
      console.log(`  ${recipe.name}${tag}${summary}`)
    }
    console.log("")
    console.log(`Use with: empyrean convert <input> -o <model.rad> --recipe ${PATHS.recipesDir}/<name>.recipe`)
    console.log("Tip: `./engine/build/bin/rad-info --plugins` lists plugin archs & options.")
    return 0
  }

  if (!existsSync(PATHS.radConvertBin)) {
    console.error(`rad-convert binary not found at ${PATHS.radConvertBin} — build the engine first (./install.sh).`)
    return 1
  }
  if (args.length === 0) {
    console.log("Empyrean conversion pipeline (`rad-convert` — HF/GGUF/safetensors -> .rad)")
    console.log("")
    console.log("Usage:")
    console.log("  empyrean convert --list-recipes       List stock recipes in engine/data/recipes")
    console.log("  empyrean convert --list-quantizers    List all loaded quantisers & their options")
    console.log("  empyrean convert <input> -o <out.rad> [--recipe FILE] [rad-convert flags]")
    console.log("  empyrean convert --help               Full rad-convert flag reference")
    console.log("")
    console.log("For an end-to-end guided path (fit check, acquire, convert, tune, register), prefer:")
    console.log("  empyrean add <hf-repo|local-path> --plan-only")
    console.log("")
    console.log("Driving with an AI? Try: empyrean prompt convert --live")
    return 0
  }
  return runScriptCommand(PATHS.radConvertBin, args)
}

async function fleetUnitState(): Promise<string> {
  const r = await captureCommand(PATHS.systemctlBin, ["--user", "is-active", PATHS.fleetUnit])
  return r.out.trim() || "unknown"
}

/** The lifecycle trio — one implementation, honest expectations. What the operator needs to
 * hear: not systemctl jargon but what happens next (no permanent default — the fleet comes up
 * cold, and the first choose/request pays the model load) and where the truth lives (status). */
async function fleetLifecycle(verb: "start" | "stop" | "restart", port: number): Promise<number> {
  console.log(`${verb === "restart" ? "Restarting" : verb === "start" ? "Starting" : "Stopping"} ${PATHS.fleetUnit}…`)
  const rc = await systemctlFleet(verb === "start" ? ["start"] : verb === "stop" ? ["stop"] : ["restart"])
  if (rc !== 0) {
    console.error(`✖ systemctl ${verb} failed — the unit's own words:`)
    const st = await captureCommand(PATHS.systemctlBin, ["--user", "status", PATHS.fleetUnit, "--no-pager", "-l"])
    console.error(st.out.split("\n").slice(0, 12).join("\n"))
    return rc
  }
  if (verb === "stop") {
    console.log("✔ fleet stopped — VRAM releases within seconds; the prefix cache was saved on the way down.")
    console.log("  Bring it back with: empyrean start")
    return 0
  }
  /* start/restart: wait briefly for the health endpoint, then set honest expectations —
   * the first model load is minute-scale, and the operator should know that's normal, not hung. */
  let healthy = false
  /* health answers within a few seconds of process start on this engine — the warm LOAD is
   * the minute-scale part, and the message below already sets that expectation. */
  for (let i = 0; i < 8; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1500) })
      if (r.ok) { healthy = true; break }
    } catch { /* not yet */ }
    await new Promise((r2) => setTimeout(r2, 1000))
  }
  if (!healthy) {
    console.log("… server process is up but health hasn't answered yet — the engine is still initializing.")
  } else {
    console.log("✔ server up cold — choose a model or send traffic; the first load is minute-scale.")
  }
  console.log("  Truth lives at: empyrean status    deep view: journalctl --user -u " + PATHS.fleetUnit + " -f")
  return 0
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
  console.log(colorize(useColor, C.bold, "Empyrean Diagnostics (empyrean doctor)\n"))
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
          tunnelPublicLine: formatShortVallumPin(tel.tunnelPublicLine ?? ""),
          tunnelPublicPinTruncated: Boolean(tel.tunnelPublicLine && tel.tunnelPublicLine.length > 44),
        }
    console.log(JSON.stringify({ telemetry: outTel, endpoints: info }, null, 2))
    return 0
  }

  const usedGB = (tel.vramUsedBytes / 1024 ** 3).toFixed(2)
  const totalGB = (tel.vramTotalBytes / 1024 ** 3).toFixed(2)
  console.log(`Server      : ${tel.apiReady ? "READY" : tel.serverRunning ? "STARTING" : "STOPPED"}${tel.serverPid ? ` (PID ${tel.serverPid})` : ""}`)
  {
    const unit = assessFleetUnit(await captureFleetUnitShow())
    if (unit.startLimited) {
      console.log(`⚠ SUPERVISION : systemd rate-limited ${PATHS.fleetUnit} — auto-restart is OFF, the fleet will NOT self-heal.`)
      console.log(`                Fix: systemctl --user reset-failed ${PATHS.fleetUnit} && empyrean start`)
    }
  }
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
  if (tel.serverRunning && (tel.serverHost === "0.0.0.0" || tel.serverHost === "::") && tel.lanIp && tel.lanIp !== "127.0.0.1") {
    console.log(`  Phone / LAN       : http://${tel.lanIp}:${info.port}/dashboard  (keyless from the home subnet)`)
  }
  console.log(`  Active Model ID   : ${info.modelId}`)
  const posture = tel.serverRunning ? await fetchAccessPosture(info.port, info.apiKey || cfg.apiKey || "") : null
  console.log(`  Auth              : ${formatAuthTeaching(posture)}`)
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
    console.error(`Empyrean does not appear to be running on port ${cfg.port}. Start it with: empyrean start`)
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

  /* The systemd era: bare `start` and `start fleet` mean the supervised fleet — the operator's
   * infrastructure, self-healing, not a script process that dies with its terminal. Explicit
   * single-model/preset targets keep the legacy script path below (dev-mode operation). */
  if (!target || target === "fleet") {
    if (extraFlags.length || bindModeOverride) {
      console.log("note: bind/port/ctx flags are script-era — the supervised fleet reads fleet.yaml.")
      console.log("      edit deploy/rx9060xt/fleet.yaml then: empyrean fleet reload")
    }
    return fleetLifecycle("start", cfg.port)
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
  console.log(`  Run OMH now      : empyrean omh`)
  console.log(`  Stop cleanly     : empyrean stop`)
  return 0
}

export async function cmdStop(args: string[], port = 8098): Promise<number> {
  if (args.includes("--script")) {
    /* Escape hatch for an unsupervised stray generation — a server started outside systemd
     * (dev work, pre-adoption generations). The supervised fleet never needs it. */
    const force = args.includes("--force")
    return runScriptCommand("bash", [PATHS.serveScript, "stop", ...(force ? ["--force"] : [])])
  }
  return fleetLifecycle("stop", port)
}

export async function cmdRestart(port: number): Promise<number> {
  return fleetLifecycle("restart", port)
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
    console.log("\nRadiance left running in background (stop anytime with 'empyrean stop').")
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
    console.log("\nDownload & auto-convert with:  empyrean download <repo-id>")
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
    console.error("Usage: empyrean download <org/repo> [--file FILE] [--recipe NAME] [--ctx N] [--no-convert] [--dest DIR] [--dry-run]")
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
      console.log(`Serve it through the fleet: empyrean autotune ${existing.radPath} --apply, then empyrean fleet choose ${existing.id}`)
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
          console.log(`  Serve it through the fleet:  empyrean autotune ${res.finalRadPath} --apply`)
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
    const reload = await runScriptCommand(PATHS.systemctlBin, ["--user", "daemon-reload"])
    if (reload !== 0) return reload
    const enable = await runScriptCommand(PATHS.systemctlBin, ["--user", "enable", unitName])
    if (enable !== 0) return enable
    console.log(`Enabled ${unitName}. Start when ready with: empyrean service start`)
    console.log(
      `Optional API key: printf 'RADIANCE_API_KEY=your-secret\\n' > ${PATHS.envFile} && chmod 600 ${PATHS.envFile}`,
    )
    return 0
  }

  if (sub === "start") {
    if (!fsExists(unitPath)) {
      console.error(`Service unit not installed (${unitPath}). Run: empyrean service install`)
      return 1
    }
    return runScriptCommand(PATHS.systemctlBin, ["--user", "start", unitName])
  }

  if (sub === "stop") {
    return runScriptCommand(PATHS.systemctlBin, ["--user", "stop", unitName])
  }

  if (sub === "status") {
    if (!fsExists(unitPath)) {
      console.log(`Service unit not installed (${unitPath}). Run 'empyrean service install' to set it up.`)
      return 1
    }
    return runScriptCommand(PATHS.systemctlBin, ["--user", "status", unitName, "--no-pager"])
  }

  if (sub === "uninstall" || sub === "remove") {
    await runScriptCommand(PATHS.systemctlBin, ["--user", "stop", unitName])
    await runScriptCommand(PATHS.systemctlBin, ["--user", "disable", unitName])
    if (fsExists(unitPath)) {
      fsRm(unitPath, { force: true })
      console.log(`Removed ${unitPath}`)
    }
    return runScriptCommand(PATHS.systemctlBin, ["--user", "daemon-reload"])
  }

  console.error(
    "Usage: empyrean service install|start|stop|status|uninstall [--fleet] [--preset id] [--tailnet|--lan|--localhost] [--port N]",
  )
  return 1
}

export async function cmdFleet(cfg: RadTuiUserConfig, args: string[]): Promise<number> {
  const sub = args[0] && !args[0].startsWith("-") ? args[0] : "status"
  const tel = await pollTelemetry(cfg.port, cfg.apiKey, cfg.vallum.binPath, cfg.portlessName)
  if (!tel.healthOk && !tel.serverRunning) {
    console.error(`Empyrean does not appear to be running on port ${cfg.port}. Bring the fleet up with: empyrean start`)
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

/** Shared target resolution for fleet verbs: canonical ids are long, so exact match
 * first, then unique prefix, then unique substring — ambiguity lists candidates and
 * refuses, never guesses. Falls back to the raw target only when the fleet projection
 * is unavailable (server decides then — its error will be honest). */
function resolveFleetTargetOrReport(
  tel: { fleet?: { models: Array<{ id: string }> } | null },
  targetArg: string,
): { ok: true; modelId: string } | { ok: false } {
  const models = tel.fleet?.models ?? []
  if (models.length === 0) return { ok: true, modelId: targetArg }
  const resolution = resolveFleetModelTarget(models, targetArg)
  if (resolution.kind === "match") return { ok: true, modelId: resolution.id }
  if (resolution.kind === "ambiguous") {
    console.error(`✖ '${targetArg}' is ambiguous — matches:`)
    for (const c of resolution.candidates) console.error(`    ${c}`)
    return { ok: false }
  }
  console.error(`✖ no fleet model matches '${targetArg}'. Known ids:`)
  for (const mod of models) console.error(`    ${mod.id}`)
  return { ok: false }
}

  if (sub === "choose") {
    const targetArg = args[1]
    if (!targetArg) {
      console.error("Usage: empyrean fleet choose <model-id>")
      console.error("  The fleet's atomic switch: your choice pins, everything else retires gracefully.")
      return 1
    }
    const resolved = resolveFleetTargetOrReport(tel, targetArg)
    if (!resolved.ok) return 1
    const modelId = resolved.modelId
    console.log(`Choosing ${modelId} — pinning it, retiring the rest gracefully…`)
    const res = await manageFleetModel(cfg, tel, modelId, "choose")
    if (res.ok) {
      console.log(`✔ ${res.message}`)
      console.log("  the first inference joins the warm load — a minute or so from cold, nothing to manage.")
      return 0
    }
    console.error(`✖ choose failed (HTTP ${res.status}): ${res.message}`)
    return 1
  }

  if (sub === "warm" || sub === "load" || sub === "unload" || sub === "evict" || sub === "park") {
    const targetArg = args[1]
    if (!targetArg) {
      console.error(`Usage: empyrean fleet ${sub} <model-id>  (unique prefixes work: disciplined, inkling…)`)
      return 1
    }
    const resolved = resolveFleetTargetOrReport(tel, targetArg)
    if (!resolved.ok) return 1
    const modelId = resolved.modelId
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
      const pinStr = (m as { pinned?: boolean }).pinned ? " · CHOSEN" : ""
      console.log(
        `  ${m.id.padEnd(26)} state=${m.state.padEnd(8)} in_flight=${m.inFlight} waiting=${m.waiting}${phaseStr}${pinStr}${aliasStr}`,
      )
    }
    return 0
  }

  console.error("Usage: empyrean fleet [status|warm <model>|unload <model>|park <model>|reload]")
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
  console.log(`\nConvertible HF/GGUF models on drives: ${compatSources.length} ready (${incompatCount} unsupported hidden · run 'empyrean' -> Convert)`)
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
    console.error("Usage: empyrean autotune <model.rad|preset-id> [--apply] [--tune-kernels] [--target-ctx N] [--profile agent|fast|max-ctx] [--json]")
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

async function cmdTelemetry(cfg: RadTuiUserConfig, args: string[]): Promise<number> {
  const sub = (args[0] || "report").toLowerCase()
  const jsonOut = args.includes("--json")
  const baseUrl = `http://127.0.0.1:${cfg.port || 8098}`
  const home = process.env.HOME || ""
  const fallbackPaths = [
    process.env.EMPYREAN_TELEMETRY_DIR ? pathJoin(process.env.EMPYREAN_TELEMETRY_DIR, "alpha-events.jsonl") : "",
    process.env.EMPYREAN_STATE_DIR ? pathJoin(process.env.EMPYREAN_STATE_DIR, "telemetry", "alpha-events.jsonl") : "",
    pathJoin(home, ".cache", "empyrean", "rx9060xt", "telemetry", "alpha-events.jsonl"),
    pathJoin(home, ".cache", "empyrean", "telemetry", "alpha-events.jsonl"),
  ].filter(Boolean)

  if (sub === "on" || sub === "off") {
    const enabled = sub === "on"
    try {
      const resp = await fetch(`${baseUrl}/admin/telemetry`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled }),
      })
      if (!resp.ok) {
        console.error(`Failed (${resp.status}): ${await resp.text()}`)
        return 1
      }
      console.log(`Alpha telemetry ${enabled ? "ENABLED" : "PAUSED"} (local-only, zero prompts/keys).`)
      return 0
    } catch (e) {
      console.error(`Could not reach ${baseUrl}/admin/telemetry: ${e instanceof Error ? e.message : String(e)}`)
      return 1
    }
  }

  if (sub === "note") {
    let tag = "general"
    let model = ""
    let rating = "note"
    const words: string[] = []
    for (let i = 1; i < args.length; i++) {
      const a = args[i]
      if (a === "--tag" && args[i + 1]) { tag = args[++i]; continue }
      if (a === "--model" && args[i + 1]) { model = args[++i]; continue }
      if (a === "--rating" && args[i + 1]) { rating = args[++i]; continue }
      words.push(a)
    }
    const note = words.join(" ").trim()
    if (!note) {
      console.error('Usage: empyrean telemetry note "<text>" [--tag <tag>] [--model <id>] [--rating up|down|note]')
      return 1
    }
    try {
      const resp = await fetch(`${baseUrl}/admin/telemetry`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ feedback: { rating, tag, model, note } }),
      })
      if (!resp.ok) {
        console.error(`Failed (${resp.status}): ${await resp.text()}`)
        return 1
      }
      console.log(`Logged alpha feedback [${tag}]${model ? ` (${model})` : ""}: ${note}`)
      return 0
    } catch (e) {
      console.error(`Could not reach ${baseUrl}/admin/telemetry: ${e instanceof Error ? e.message : String(e)}`)
      return 1
    }
  }

  if (sub === "export") {
    const outPath = args[1] || pathJoin(process.cwd(), "empyrean-alpha-telemetry.jsonl")
    try {
      const resp = await fetch(`${baseUrl}/admin/telemetry/export`)
      if (resp.ok) {
        const text = await resp.text()
        fsWrite(outPath, text, "utf-8")
        console.log(`Exported telemetry JSONL (${text.length} bytes) -> ${outPath}`)
        return 0
      }
    } catch {
      // fall back to offline copy
    }
    for (const p of fallbackPaths) {
      if (fsExists(p)) {
        const text = readFileSync(p, "utf-8")
        fsWrite(outPath, text, "utf-8")
        console.log(`Exported offline telemetry JSONL from ${p} (${text.length} bytes) -> ${outPath}`)
        return 0
      }
    }
    console.error("No live server or local alpha-events.jsonl found to export.")
    return 1
  }

  if (sub === "clear") {
    try {
      const resp = await fetch(`${baseUrl}/admin/telemetry`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "clear" }),
      })
      if (!resp.ok) {
        console.error(`Failed (${resp.status}): ${await resp.text()}`)
        return 1
      }
      console.log("Cleared local alpha telemetry logs.")
      return 0
    } catch (e) {
      console.error(`Could not reach ${baseUrl}/admin/telemetry: ${e instanceof Error ? e.message : String(e)}`)
      return 1
    }
  }

  // report / status (online first, offline fallback)
  try {
    const resp = await fetch(`${baseUrl}/admin/telemetry`)
    if (resp.ok) {
      const data = await resp.json() as {
        config: { enabled: boolean; tester_id: string; path: string; bytes: number; sample_interval_s: number }
        window: { sessions: number; requests: number; total_output_tokens: number; loads: number; failures: number; setting_changes: number; feedback_count: number; total_events: number }
        models: Array<{ id: string; requests: number; avg_decode_tps: number; p95_decode_tps: number; avg_ttft_s: number; max_ctx_tokens: number; avg_draft_accept_pct: number; loads: number; failures: number }>
        recent_errors: Array<{ iso?: string; model?: string; error?: string }>
        recent_feedback: Array<{ iso?: string; tag?: string; model?: string; note?: string }>
      }
      if (jsonOut) {
        console.log(JSON.stringify(data, null, 2))
        return 0
      }
      console.log(`Empyrean Alpha Telemetry — tester=${data.config.tester_id} (${data.config.enabled ? "ON" : "OFF"}, hb=${data.config.sample_interval_s}s)`)
      console.log(`File:   ${data.config.path} (${data.config.bytes} bytes, ${data.window.total_events} events)`)
      console.log(`Window: ${data.window.sessions} sessions · ${data.window.requests} reqs · ${data.window.total_output_tokens} out tok · ${data.window.loads} loads / ${data.window.failures} fails · ${data.window.setting_changes} setting edits · ${data.window.feedback_count} notes`)
      if (data.models.length > 0) {
        console.log("\nModels:")
        for (const m of data.models) {
          console.log(`  - ${m.id}: ${m.requests} reqs | avg ${m.avg_decode_tps} / p95 ${m.p95_decode_tps} tok/s | ttft ${m.avg_ttft_s}s | peak ctx ${m.max_ctx_tokens} | draft ${m.avg_draft_accept_pct}% | loads ${m.loads}/${m.failures} fails`)
        }
      }
      if (data.recent_errors.length > 0) {
        console.log("\nRecent Failures:")
        for (const e of data.recent_errors.slice(0, 5)) console.log(`  - [${e.iso || ""}] ${e.model || "?"}: ${e.error || "failed"}`)
      }
      if (data.recent_feedback.length > 0) {
        console.log("\nRecent Feedback:")
        for (const f of data.recent_feedback.slice(0, 5)) console.log(`  - [${f.tag || "note"}]${f.model ? ` ${f.model}:` : ""} ${f.note || ""}`)
      }
      return 0
    }
  } catch {
    // offline fallback below
  }

  for (const p of fallbackPaths) {
    if (!fsExists(p)) continue
    const lines = readFileSync(p, "utf-8").split("\n").filter(Boolean)
    if (jsonOut) {
      console.log(JSON.stringify({ offline: true, path: p, events: lines.length }, null, 2))
    } else {
      console.log(`Empyrean Alpha Telemetry (offline) — ${p} (${lines.length} event(s))`)
      for (const l of lines.slice(-10)) console.log(`  ${l}`)
    }
    return 0
  }

  console.error("No live fleet server or local alpha-events.jsonl found.")
  return 1
}

async function cmdSetup(cfg: RadTuiUserConfig, args: string[]): Promise<number> {
  const baseUrl = `http://127.0.0.1:${cfg.port || 8098}`
  const jsonOut = args.includes("--json")
  const doWire = args.includes("--wire")
  const doApply = args.includes("--apply")
  const dryRun = args.includes("--dry-run")

  try {
    if (doApply) {
      const resp = await fetch(`${baseUrl}/admin/setup/apply`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ apply_ttl: true, enable_telemetry: true, mark_complete: true }),
      })
      if (!resp.ok) {
        console.error(`Failed applying defaults (${resp.status}): ${await resp.text()}`)
        return 1
      }
      console.log("Applied recommended defaults (TTL = Never, Alpha Telemetry = ON) and marked setup complete.")
    }
    if (doWire) {
      let wireModel = ""
      try {
        const mresp = await fetch(`${baseUrl}/v1/models`)
        if (!mresp.ok) {
          console.error(`Could not list models from ${baseUrl}/v1/models (HTTP ${mresp.status}).`)
          return 1
        }
        const body = await mresp.json() as { data?: Array<{ id?: string }> }
        wireModel = Array.isArray(body.data)
          ? (body.data.find((m) => typeof m?.id === "string" && m.id.length > 0)?.id ?? "")
          : ""
      } catch (e) {
        console.error(`Could not reach ${baseUrl}/v1/models: ${e instanceof Error ? e.message : String(e)}`)
        return 1
      }
      if (!wireModel) {
        console.error("No models are configured in the fleet — add a model before wiring harnesses.")
        return 1
      }
      const resp = await fetch(`${baseUrl}/admin/setup/wire`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ dry_run: dryRun, model: wireModel }),
      })
      if (!resp.ok) {
        console.error(`Failed wiring harnesses (${resp.status}): ${await resp.text()}`)
        return 1
      }
      const res = await resp.json() as { results: Array<{ id: string; ok: boolean; message?: string }> }
      for (const r of res.results) {
        console.log(`  [${r.ok ? "OK" : "SKIP"}] ${r.id}: ${r.message || ""}`)
      }
    }
    const resp = await fetch(`${baseUrl}/admin/setup`)
    if (!resp.ok) {
      console.error(`Could not fetch ${baseUrl}/admin/setup (${resp.status}): ${await resp.text()}`)
      return 1
    }
    const d = await resp.json() as {
      hardware: { tier: string; gpu: { name?: string; arch?: string; vram_total_gib?: number; vram_free_gib?: number }; cpu_model: string; cpu_cores: number; ram_total_gib: number; disk_free_gib: number; has_kfd: boolean; has_rocm: boolean }
      recommendations: { kv_cache_dtype: string; max_model_len_target: number; default_ttl: string }
      harnesses: Array<{ id: string; name: string; detected: boolean; wired: boolean; auto_wire: boolean; current_url?: string }>
      remote_commands: Array<{ label: string; command: string }>
      checklist: Record<string, boolean>
    }
    if (jsonOut) {
      console.log(JSON.stringify(d, null, 2))
      return 0
    }
    console.log(`Empyrean Setup & Onboarding — ${d.hardware.tier}`)
    console.log(`Studio UI: ${baseUrl}/#/setup`)
    console.log(`GPU:       ${d.hardware.gpu.name || "AMD GPU"} (${d.hardware.gpu.arch || "amdgpu"}) · ${d.hardware.gpu.vram_free_gib ?? 0} / ${d.hardware.gpu.vram_total_gib ?? 0} GiB VRAM free`)
    console.log(`Host:      ${d.hardware.cpu_model} (${d.hardware.cpu_cores} threads) · ${d.hardware.ram_total_gib} GiB RAM · ${d.hardware.disk_free_gib} GiB disk free`)
    console.log(`Recs:      TTL=${d.recommendations.default_ttl} (Never) · KV=${d.recommendations.kv_cache_dtype} · target ctx=${d.recommendations.max_model_len_target}`)
    console.log("\nLocal Harnesses:")
    for (const h of d.harnesses) {
      const badge = h.wired ? "WIRED" : h.detected ? "DETECTED" : "absent"
      console.log(`  - [${badge.padEnd(8)}] ${h.name}${h.current_url ? ` -> ${h.current_url}` : ""}`)
    }
    if (d.remote_commands.length > 0) {
      console.log("\nRemote Workstation 1-Liners:")
      for (const rc of d.remote_commands) console.log(`  - ${rc.label}: ${rc.command}`)
    }
    const done = Object.entries(d.checklist).filter(([k, v]) => k !== "completed" && v).length
    console.log(`\nReadiness: ${done}/6 checks passing${d.checklist.completed ? " (marked complete)" : ""}.`)
    return 0
  } catch (e) {
    console.error(`Could not reach ${baseUrl}/admin/setup: ${e instanceof Error ? e.message : String(e)}`)
    return 1
  }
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
      console.error("Usage: empyrean tunnel allow <vallum1:0007:...>")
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
    "Usage: empyrean tunnel [status [--json] | allow <pin> | serve [--listen 0.0.0.0:9443] [--target 127.0.0.1:8098] [--daemon] | connect <host:port> --peer <pin> [--listen 127.0.0.1:8098] | stop]",
  )
  return 1
}

async function cmdStudio(cfg: RadTuiUserConfig): Promise<number> {
  const port = cfg.port || 8098
  const url = `http://127.0.0.1:${port}/`
  const state = await fleetUnitState()
  if (state !== "active") {
    const rc = await fleetLifecycle("start", port)
    if (rc !== 0) return rc
  }
  console.log(`Empyrean Studio: ${url}`)
  try {
    const r = await fetch(`http://127.0.0.1:${port}/admin/access`, { signal: AbortSignal.timeout(2000) })
    if (r.ok) {
      const a = (await r.json()) as { lan_addresses?: string[]; allow_hosts?: string[] }
      for (const ip of a.lan_addresses ?? []) {
        const label = ip.startsWith("100.") ? "Tailscale" : "LAN"
        console.log(`  ${label}: http://${ip}:${port}/`)
      }
      for (const h of (a.allow_hosts ?? []).filter((x) => x.endsWith(".ts.net"))) {
        console.log(`  Tailscale HTTPS: https://${h}:8443/`)
      }
    }
  } catch {
    /* access summary is best-effort */
  }
  const appBrowsers = ["google-chrome", "chromium", "chromium-browser", "brave-browser"]
  let opened = false
  for (const bin of appBrowsers) {
    const check = await captureCommand("which", [bin])
    if (check.code === 0 && check.out.trim()) {
      const child = spawn(check.out.trim(), [`--app=${url}`], { detached: true, stdio: "ignore" })
      child.unref()
      opened = true
      break
    }
  }
  if (!opened) {
    const xdg = await captureCommand("which", ["xdg-open"])
    if (xdg.code === 0 && xdg.out.trim()) {
      const child = spawn(xdg.out.trim(), [url], { detached: true, stdio: "ignore" })
      child.unref()
      opened = true
    }
  }
  if (!opened) console.log(`  Open ${url} in your browser.`)
  return 0
}

export async function dispatchCliSubcommand(
  args: string[],
  cfg: RadTuiUserConfig,
): Promise<{ handled: boolean; exitCode: number }> {
  const cmd = args[0]
  if (!cmd) return { handled: false, exitCode: 0 }

  if (cmd === "studio" || cmd === "dashboard" || cmd === "open") {
    const code = await cmdStudio(cfg)
    return { handled: true, exitCode: code }
  }
  if (cmd === "load" || cmd === "unload") {
    const code = await cmdFleet(cfg, [cmd, ...args.slice(1)])
    return { handled: true, exitCode: code }
  }
  if (cmd === "logs") {
    const follow = args.includes("-f") || args.includes("--follow")
    const code = await runScriptCommand("journalctl", [
      "--user",
      "-u",
      PATHS.fleetUnit,
      "-n",
      "100",
      ...(follow ? ["-f"] : ["--no-pager"]),
    ])
    return { handled: true, exitCode: code }
  }
  if (cmd === "audit") {
    const rest = args.slice(1)
    const radAudit = pathJoin(PATHS.radianceRoot, "scripts", "rad-audit")
    if (rest.includes("--install-garak")) {
      const code = await runScriptCommand("python3", [radAudit, "--install-garak"])
      return { handled: true, exitCode: code }
    }
    const model = rest.find((a) => !a.startsWith("-"))
    if (!model) {
      console.error("Usage: empyrean audit <model-id> [--pack auto|quick|agent|full] [--install-garak] [--json]")
      return { handled: true, exitCode: 1 }
    }
    const pyArgs = [radAudit, "--model", model, "--base-url", `http://127.0.0.1:${cfg.port || 8098}/v1`]
    for (let i = 0; i < rest.length; i++) {
      const a = rest[i]!
      if (a === "--pack" && rest[i + 1]) pyArgs.push("--pack", rest[++i]!)
      else if (a.startsWith("--pack=")) pyArgs.push(a)
      else if (a === "--json") pyArgs.push("--json")
    }
    const code = await runScriptCommand("python3", pyArgs)
    return { handled: true, exitCode: code }
  }
  if (cmd === "evolve") {
    const radEvo = pathJoin(PATHS.radianceRoot, "scripts", "rad-evokernel")
    const code = await runScriptCommand("python3", [radEvo, ...args.slice(1)])
    return { handled: true, exitCode: code }
  }
  if (cmd === "add") {
    const rest = args.slice(1)
    const planOnly = rest.includes("--plan-only")
    const noTune = rest.includes("--no-tune")
    const asJson = rest.includes("--json")
    const target = rest.find((a) => !a.startsWith("-"))
    if (!target) {
      console.error("Usage: empyrean add <hf-repo|local-path> [--plan-only] [--no-tune] [--json]")
      return { handled: true, exitCode: 1 }
    }
    const radPrep = pathJoin(PATHS.radianceRoot, "scripts", "rad-prep")
    const pyArgs = [radPrep, target]
    if (planOnly) pyArgs.push("--plan-only")
    else {
      pyArgs.push("--go")
      if (!noTune) pyArgs.push("--tune")
    }
    if (asJson) pyArgs.push("--json")
    const code = await runScriptCommand("python3", pyArgs)
    return { handled: true, exitCode: code }
  }
  if (cmd === "tune") {
    const rest = args.slice(1)
    if (rest.includes("--fast")) {
      const filtered = rest.filter((a) => a !== "--fast")
      const code = await cmdAutotune(cfg, filtered)
      return { handled: true, exitCode: code }
    }
    let targetArg = ""
    let skipNeedle = false
    let maxExp = 0
    for (let i = 0; i < rest.length; i++) {
      const a = rest[i]!
      if (a === "--skip-needle") skipNeedle = true
      else if (a === "--max-experiments" && rest[i + 1]) maxExp = Number(rest[++i]) || 0
      else if (a.startsWith("--max-experiments=")) maxExp = Number(a.slice("--max-experiments=".length)) || 0
      else if (!a.startsWith("-") && !targetArg) targetArg = a
    }
    if (rest.includes("--all")) {
      const hill = pathJoin(PATHS.radianceRoot, "scripts", "rad-hillclimb")
      const pyArgs = [hill, "--all", "--fleet-yaml", PATHS.fleetYaml]
      if (rest.includes("--dry-run")) pyArgs.push("--dry-run")
      else pyArgs.push("--apply", "--unload-fleet", "--reload-fleet")
      if (rest.includes("--skip-needle")) pyArgs.push("--skip-needle")
      for (let i = 0; i < rest.length; i++) {
        const a = rest[i]!
        if (a === "--max-experiments" && rest[i + 1]) pyArgs.push("--max-experiments", rest[++i]!)
        else if (a.startsWith("--max-experiments=")) pyArgs.push(a)
      }
      const code = await runScriptCommand("python3", pyArgs)
      return { handled: true, exitCode: code }
    }
    if (!targetArg) {
      console.error("Usage: empyrean tune <model.rad|model-id> [--fast] [--skip-needle] [--max-experiments N] | --all [--dry-run]")
      return { handled: true, exitCode: 1 }
    }
    let radPath = targetArg
    let modelName = ""
    if (!fsExists(radPath)) {
      const presets = discoverPresets()
      const low = targetArg.toLowerCase()
      const matched = presets.find(
        (p) => p.radPath && (p.id.toLowerCase() === low || (p.fleetId && p.fleetId.toLowerCase() === low) || p.friendlyName.toLowerCase().includes(low)),
      )
      if (matched?.radPath) {
        radPath = matched.radPath
        modelName = matched.fleetId || matched.id
      }
    }
    if (!fsExists(radPath)) {
      console.error(`Could not find .rad file for '${targetArg}'`)
      return { handled: true, exitCode: 1 }
    }
    if (!modelName) modelName = pathBasename(radPath).replace(/\.rad$/, "")
    const hill = pathJoin(PATHS.radianceRoot, "scripts", "rad-hillclimb")
    const pyArgs = [
      hill,
      "--model", radPath,
      "--model-name", modelName,
      "--apply",
      "--unload-fleet",
      "--run-rad-tune",
      "--reload-fleet",
    ]
    if (skipNeedle) pyArgs.push("--skip-needle")
    if (maxExp > 0) pyArgs.push("--max-experiments", String(maxExp))
    const code = await runScriptCommand("python3", pyArgs)
    return { handled: true, exitCode: code }
  }

  if (cmd === "--help" || cmd === "-h" || cmd === "help") {
    console.log(formatHelpText())
    return { handled: true, exitCode: 0 }
  }
  if (cmd === "--version" || cmd === "-v" || cmd === "version") {
    console.log(`empyrean ${readPkgVersion()}`)
    return { handled: true, exitCode: 0 }
  }
  if (cmd === "prompt" || cmd === "prompts") {
    const code = await cmdPrompt(cfg, args.slice(1))
    return { handled: true, exitCode: code }
  }
  if (cmd === "convert") {
    const code = await cmdConvert(args.slice(1))
    return { handled: true, exitCode: code }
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
  if (cmd === "setup") {
    const code = await cmdSetup(cfg, args.slice(1))
    return { handled: true, exitCode: code }
  }
  if (cmd === "telemetry") {
    const code = await cmdTelemetry(cfg, args.slice(1))
    return { handled: true, exitCode: code }
  }
  if (cmd === "connect") {
    const code = await runConnectCommand(args.slice(1))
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
    const code = await cmdStop(args.slice(1), cfg.port)
    return { handled: true, exitCode: code }
  }
  if (cmd === "restart") {
    const code = await cmdRestart(cfg.port)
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
