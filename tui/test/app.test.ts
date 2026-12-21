import { strict as assert } from "node:assert"
import { mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs"
import { basename, join } from "node:path"
import { tmpdir } from "node:os"
import test from "node:test"
import { createTestApp } from "tui"

process.env.RADTUI_NO_RADCORE = "1"

import { dispatchCliSubcommand, formatGuideText, formatHelpText } from "../src/cli.ts"
import { DEFAULT_USER_CONFIG, PATHS, readEnvFileValue, resolveRadianceApiKey, telemetryModeTimings } from "../src/config.ts"
import {
  buildRadConvertCommandPreview,
  buildUnifiedFitCatalog,
  computeDualFit,
  detectHardwareProfile,
  filterAndSortFitRows,
  OFFICIAL_RADIANCE_HF_CATALOG,
  scoreModelFit,
} from "../src/fit.ts"
import { buildDownloadPlan, buildHfDownloadArgs, classifyRepoFiles } from "../src/hf.ts"
import { createAppContext, createRadTuiApp } from "../src/index.ts"
import { applyInspectionResult } from "../src/views/download.ts"
import { filterLogLines } from "../src/views/logs.ts"
import { getVisiblePresets } from "../src/views/models.ts"
import { buildSettingsRows, createInitialSettingsState } from "../src/views/settings.ts"
import {
  buildConvertArgs,
  buildEndpointInfo,
  buildOmhConfigSnippets,
  buildVallumBridgeCommand,
  canUseNativeFleetForPreset,
  computeStreamStats,
  discoverPresets,
  discoverRecipes,
  filterMatchingRecipes,
  fleetDisplayName,
  generateSystemdUnit,
  getLocalProbeHost,
  humanizeModelTitle,
  formatShortVallumPin,
  needsMediumReasoning,
  parseFleetStatus,
  parseFleetYamlModels,
  parseRadianceStats,
  parseTailscaleServeHttpsUrl,
  runDoctorChecks,
  scanLocalRadFiles,
  telemetryAuthBackoffMs,
} from "../src/system.ts"

test("Radiance API key resolution reads shell-style fleet env without exposing secrets", () => {
  const dir = mkdtempSync(join(tmpdir(), "radtui-auth-env-"))
  const fleetEnv = join(dir, "fleet.env")
  const tuiEnv = join(dir, "radtui.env")
  writeFileSync(fleetEnv, "# comment\nnot-an-assignment\nexport RADIANCE_API_KEY='fleet secret'\n")
  writeFileSync(tuiEnv, 'RADIANCE_API_KEY="tui secret"\n')

  assert.equal(readEnvFileValue(fleetEnv, "RADIANCE_API_KEY"), "fleet secret")
  assert.equal(readEnvFileValue(tuiEnv, "RADIANCE_API_KEY"), "tui secret")
  assert.equal(resolveRadianceApiKey(" configured ", {}, [fleetEnv, tuiEnv]), "configured")
  assert.equal(resolveRadianceApiKey("", { RADIANCE_API_KEY: " process " }, [fleetEnv, tuiEnv]), "process")
  assert.equal(resolveRadianceApiKey("", {}, [fleetEnv, tuiEnv]), "fleet secret")
  assert.equal(resolveRadianceApiKey("", {}, [join(dir, "missing.env")]), "")
})

test("telemetry auth backoff rises quickly and caps without disabling recovery", () => {
  assert.equal(telemetryAuthBackoffMs(1), 5000)
  assert.equal(telemetryAuthBackoffMs(2), 15000)
  assert.equal(telemetryAuthBackoffMs(3), 30000)
  assert.equal(telemetryAuthBackoffMs(4), 60000)
  assert.equal(telemetryAuthBackoffMs(99), 60000)
})

test("settings rows expose telemetry modes and keep debug probes behind the advanced wall", () => {
  assert.equal(telemetryModeTimings("passive").watcherIntervalMs, 5000)
  assert.equal(telemetryModeTimings("normal").watcherIntervalMs, 5000)
  assert.equal(telemetryModeTimings("debug").watcherIntervalMs, 1200)

  const cfg = structuredClone(DEFAULT_USER_CONFIG)
  const st = createInitialSettingsState()
  const closed = buildSettingsRows(cfg, st)
  assert.ok(closed.some((row) => row.id === "telemetry-mode"))
  assert.ok(closed.some((row) => row.id === "advanced"))
  assert.ok(!closed.some((row) => row.id === "debug-probe"))
  st.advancedOpen = true
  const open = buildSettingsRows(cfg, st)
  assert.ok(open.some((row) => row.id === "debug-probe"))
})

test("discoverPresets parses placement accurately and filterMatchingRecipes narrows recipes cleanly", () => {
  const presets = discoverPresets()
  assert.ok(presets.length >= 4)
  const qwen38 = presets.find((p) => p.id === "qwen3.8-27b-iq3r-s-v4")
  assert.ok(qwen38)
  assert.equal(qwen38.friendlyName, "Qwen 3.8 27B (DFlash2)") // from fleet metadata display_name, not a hardcoded string
  assert.equal(qwen38.placement, "all_vram")
  assert.equal(qwen38.sourceType, "preset")

  // Replicated .rad containers are storage copies of one logical model, not separate fleet entries.
  // The fleet-configured NVMe copy stays primary while the USB backup remains visible as a copy.
  const qwenFile = "qwen3.8-27b-iq3r-s-v4.rad"
  assert.equal(presets.filter((p) => basename(p.radPath) === qwenFile).length, 1)
  const fleetQwen = parseFleetYamlModels(PATHS.fleetYaml).find((e) => e.id === "qwen3.8-27b-iq3r-s-v4")
  assert.ok(fleetQwen)
  assert.equal(qwen38.radPath, fleetQwen.radPath)
  // canonical is empyrean post-rebrand-migration; the radiance spelling is the
  // symlink-bridged pre-migration layout — both are the same directory
  assert.ok(
    qwen38.radPath.includes("/.local/share/empyrean/fast/") || qwen38.radPath.includes("/.local/share/radiance/fast/"),
    `expected local-share fast/ placement, got ${qwen38.radPath}`,
  )
  assert.ok((qwen38.copies?.length ?? 0) >= 2, `expected primary + backup copies, got ${JSON.stringify(qwen38.copies)}`)
  assert.ok(qwen38.copies?.some((c) => c.primary && c.path === qwen38.radPath))
  assert.ok(qwen38.copies?.some((c) => !c.primary && c.path.includes("/mnt/")))

  // Symlinked .rad files are first-class scan results: the fast/ directory uses them as
  // stable access paths, and missing them hides non-fleet containers entirely.
  const scanTmp = mkdtempSync(join(tmpdir(), "radtui-scan-"))
  writeFileSync(join(scanTmp, "real.rad"), "rad")
  symlinkSync(join(scanTmp, "real.rad"), join(scanTmp, "link.rad"))
  const scanned = scanLocalRadFiles([scanTmp], 1)
  assert.ok(scanned.includes(join(scanTmp, "real.rad")))
  assert.ok(scanned.includes(join(scanTmp, "link.rad")))

  assert.equal(humanizeModelTitle("gpt-oss-20b-iq4r-v4"), "GPT OSS 20B")
  assert.equal(humanizeModelTitle("startlux-2b-iq8r"), "StartLux 2B")
  assert.equal(humanizeModelTitle("nanbeige-3b-iq8r-df2i8"), "Nanbeige 3B DF2-I8")
  assert.equal(humanizeModelTitle("gemma4-e4b-w4a8"), "Gemma 4 E4B")
  assert.equal(humanizeModelTitle("foo-dflash2"), "Foo DFlash2")
  assert.equal(humanizeModelTitle("qwen4-35b-a3b-iq6r-mtp"), "Qwen 4 35B A3B MTP")

  const recipes = discoverRecipes()
  const filtered = filterMatchingRecipes(
    {
      id: "/mock/models/gemma-4-E4B-it",
      name: "gemma-4-E4B-it",
      kind: "hf",
      path: "/mock/models/gemma-4-E4B-it",
      sizeBytes: 15 * 1024 ** 3,
      modelType: "gemma4",
      suggestedRecipe: "gemma4-e4b-bf16-w4a8.recipe",
      compatNote: "",
    },
    recipes,
  )
  assert.ok(filtered.length <= 10, `expected concise recipe list, got ${filtered.length}`)
  assert.equal(filtered[0]?.name, "gemma4-e4b-bf16-w4a8.recipe")
})

test("the naming law: fleet models render display_name or canonical id, never an invented title", () => {
  /* The confusion this pins: one model used to appear as a humanized filename invention in
   * the TUI, its canonical id in the dashboard, and its canonical id in hermes configs.
   * The law for fleet models — operator-authored metadata display_name, else the canonical
   * entry id. Nothing else may appear. */
  const entries = parseFleetYamlModels(PATHS.fleetYaml)
  for (const p of discoverPresets().filter((x) => x.inFleet)) {
    const entry = entries.find((e) => e.id === p.fleetId)
    assert.ok(entry, `fleet preset ${p.id} must resolve to a fleet.yaml entry`)
    assert.equal(
      p.friendlyName,
      entry.displayName || entry.id,
      `${p.id}: friendlyName must be the curated display_name or the canonical id, got ${p.friendlyName}`,
    )
  }
  /* the fallback leg, pinned directly: a fleet entry without display_name IS its canonical id */
  assert.equal(fleetDisplayName({ displayName: "", id: "inkling-2-mini-iq4r-v4" } as never), "inkling-2-mini-iq4r-v4")
  assert.equal(fleetDisplayName({ displayName: "Qwen 3.8 27B (DFlash2)", id: "q" } as never), "Qwen 3.8 27B (DFlash2)")
})

test("buildConvertArgs and buildVallumBridgeCommand use clean non-placeholder prompts", () => {
  const args = buildConvertArgs({
    sourcePath: "/mock/models/gemma-4-E4B-it",
    outputPath: "/tmp/out.rad",
    recipePath: join(PATHS.recipesDir, "gemma4-e4b-bf16-w4a8.recipe"),
    maxCtx: 65536,
  })
  assert.equal(args.includes("--recipe"), true)

  const vCmd = buildVallumBridgeCommand(
    {
      enabled: true,
      binPath: "vallum-demo",
      mode: "vallum-lan",
      suite: "0x0007 (PostLatticeDecaf448Dual)",
      rendezvousAddr: "",
      advertiseAddr: "",
      phrase: "",
    },
    8098,
    "100.64.0.10",
  )
  assert.equal(vCmd, "vallum-demo offer --lan")
})

test("6-Tab Workspace navigation, Ctrl+K palette, Vallum PQC, Settings, and ? help work smoothly at 100x30 and 120x36", () => {
  const ctx = createAppContext()
  ctx.userConfig.bindMode = "lan"
  ctx.network.selectedChoice = "lan"
  ctx.telemetry.lanIp = "192.0.2.20"
  ctx.telemetry.tailscaleOnline = true
  ctx.telemetry.tailscaleIp = "100.64.0.10"
  ctx.telemetry.tailscaleHost = "domain"
  ctx.telemetry.vramUsedBytes = Math.round(1.36 * 1024 ** 3)
  ctx.userConfig.telemetryMode = "normal"
  // Seed sample convert sources so Convert wizard steps work deterministically even in sandbox
  if (ctx.convert.sources.length === 0) {
    ctx.convert.sources = [
      {
        id: "/mock/gemma-4-E4B-it",
        name: "gemma-4-E4B-it",
        kind: "hf",
        path: "/mock/gemma-4-E4B-it",
        sizeBytes: 15 * 1024 ** 3,
        modelType: "gemma4",
        suggestedRecipe: "gemma4-e4b-bf16-w4a8.recipe",
        compatNote: "HF BF16 Gemma-4 E4B matches stock gemma4-e4b W4A8 recipe.",
      },
    ]
    ctx.convert.selectedSourceId = "/mock/gemma-4-E4B-it"
    ctx.convert.selectedRecipeName = "gemma4-e4b-bf16-w4a8.recipe"
  }

  let stopped = false
  const app = createTestApp({
    columns: 100,
    rows: 30,
    ...createRadTuiApp(ctx, { stop: () => (stopped = true), headless: true }),
  })
  app.settle()

  // 1. Lands directly on Tab [1] Models (with Tabs bar + @json-render/tui GPU telemetry, no fake Fleet entry)
  let screen = app.screen().join("\n")
  assert.equal(ctx.screen, "models")
  assert.ok(screen.includes("Radiance"))
  assert.ok(screen.includes("[1] Models"))
  assert.ok(!screen.includes("[1] Models & Fleet"))
  assert.ok(!screen.includes("Paid-API"))
  assert.ok(!screen.includes("Fleet Mode"))
  assert.ok(screen.includes("[2] Access"))
  assert.ok(screen.includes("[6] Settings"))
  assert.ok(screen.includes("Models ("))
  assert.ok(screen.includes("Qwen 3.8 27B"))
  assert.ok(screen.includes("Live GPU Telemetry"))
  assert.ok(!screen.includes("What would you like to do?"))

  // Advanced drawer opens/closes cleanly on Models tab
  app.press("a")
  app.settle()
  assert.ok(app.screen().join("\n").includes("Advanced Launch Options"))
  app.press("escape")
  app.settle()
  assert.equal(ctx.models.advancedOpen, false)

  // 2. Press '4' -> Library & Convert (llmfit explorer by default) -> [f]/[o]/[c] -> [m] cycles convert -> hf -> fit
  app.press("4")
  app.settle()
  assert.equal(ctx.screen, "hub")
  assert.equal(ctx.hub.mode, "fit")
  const fitScreen = app.screen().join("\n")
  assert.ok(fitScreen.includes("Hardware Fit (llmfit)"), `Expected llmfit badge in:\n${fitScreen}`)
  assert.ok(fitScreen.includes("Score"), `Expected Score column in:\n${fitScreen}`)
  assert.ok(fitScreen.includes("tok/s"), `Expected tok/s column in:\n${fitScreen}`)
  assert.ok(fitScreen.includes("[o]Sort"), `Expected truthful sort key in:\n${fitScreen}`)
  assert.ok(!fitScreen.includes("[s]Sort"), `Stale sort key remained in:\n${fitScreen}`)
  app.press("f")
  app.settle()
  assert.equal(ctx.hub.fitFilter, "perfect")
  app.press("f")
  app.press("f")
  app.press("f") // back to "runnable"
  app.press("o")
  app.settle()
  assert.equal(ctx.hub.sortMode, "tps")
  app.press("m")
  app.settle()
  assert.equal(ctx.hub.mode, "convert")
  assert.ok(app.screen().join("\n").includes("Step 1 of 3"))
  app.press("enter")
  app.settle()
  assert.equal(ctx.convert.step, 2)
  assert.ok(app.screen().join("\n").includes("Step 2 of 3"))
  app.press("enter")
  app.settle()
  assert.equal(ctx.convert.step, 3)
  assert.ok(app.screen().join("\n").includes("Step 3 of 3"))
  app.press("escape")
  app.settle()
  assert.equal(ctx.convert.step, 2)
  app.press("escape")
  app.settle()
  assert.equal(ctx.convert.step, 1)
  app.press("m")
  app.settle()
  assert.equal(ctx.hub.mode, "hf")
  assert.ok(app.screen().join("\n").includes("Hugging Face Hub"))
  app.press("m")
  app.settle()
  assert.equal(ctx.hub.mode, "fit")

  // 3. Press '2' -> Access & Tunnel tab (stopped state-aware flow + Vallum PQC)
  app.press("2")
  app.settle()
  assert.equal(ctx.screen, "network")
  screen = app.screen().join("\n")
  assert.ok(screen.includes("Step 1 of 2"), `Expected Step 1 of 2 in:\n${screen}`)
  assert.ok(screen.includes("Home LAN (Recommended)"), `Expected LAN option in:\n${screen}`)
  assert.ok(screen.includes("Vallum PQC Tunnel (0x0007)"), `Expected Vallum option in:\n${screen}`)
  assert.ok(screen.includes("Not Serving Yet"), `Expected Not Serving Yet in:\n${screen}`)
  assert.ok(!screen.includes("203.0.113.10"))

  // Vallum subview roundtrip via [v]
  app.press("v")
  app.settle()
  assert.equal(ctx.network.subview, "vallum")
  assert.ok(app.screen().join("\n").includes("Vallum Post-Quantum Tunnel"))
  app.press("escape")
  app.settle()
  assert.equal(ctx.network.subview, "access")

  // Selecting Tailscale Tailnet (index 2: lan -> down -> vallum -> down -> tailnet) guides to Models Step 2
  app.press("down")
  app.press("down")
  app.press("enter")
  app.settle()
  assert.equal(ctx.userConfig.bindMode, "tailnet")
  assert.equal(ctx.screen, "models")
  assert.equal(ctx.models.returnToNetworkAfterStart, true)
  const step2Screen = app.screen().join("\n")
  assert.ok(step2Screen.includes("Step 2 of 2: Pick a Model"), `Expected Step 2 title in:\n${step2Screen}`)
  assert.ok(
    step2Screen.includes("Tailscale") && step2Screen.includes("100.64.0.10"),
    `Expected tailnet target in:\n${step2Screen}`,
  )

  // 4. Press '3' -> Chat tab -> Alt+1 returns to Models
  app.press("3")
  app.settle()
  assert.equal(ctx.screen, "chat")
  assert.ok(app.screen().join("\n").includes("No AI Model Running Yet"))
  app.press("ctrl+1")
  app.settle()
  assert.equal(ctx.screen, "models")

  // 5. Ctrl+K Command Palette filters and switches to Monitor & Logs tab
  app.press("ctrl+k")
  app.settle()
  assert.equal(ctx.palette.open, true)
  assert.ok(app.screen().join("\n").includes("Command Palette (Ctrl+K)"))
  app.type("Monitor")
  app.settle()
  app.press("enter")
  app.settle()
  assert.equal(ctx.palette.open, false)
  assert.equal(ctx.screen, "logs")

  // 6. Press '6' -> Settings tab: telemetry mode cycles and debug tools stay behind the advanced wall
  app.press("6")
  app.settle()
  assert.equal(ctx.screen, "settings")
  const settingsScreen = app.screen().join("\n")
  assert.ok(settingsScreen.includes("Telemetry probes"), `Expected settings rows in:\n${settingsScreen}`)
  assert.ok(settingsScreen.includes("normal · API every 5s"), `Expected normal telemetry value in:\n${settingsScreen}`)
  assert.ok(!settingsScreen.includes("Run live API probe"), `Debug probe leaked before advanced wall:\n${settingsScreen}`)
  app.press("t")
  app.settle()
  assert.equal(ctx.userConfig.telemetryMode, "debug")
  assert.ok(app.screen().join("\n").includes("debug · API every 1.2s"))
  app.press("t")
  app.settle()
  assert.equal(ctx.userConfig.telemetryMode, "passive")
  assert.ok(app.screen().join("\n").includes("passive · no HTTP probes"))
  app.press("a")
  app.settle()
  assert.equal(ctx.settings.advancedOpen, true)
  assert.ok(app.screen().join("\n").includes("Run live API probe"))
  app.press("escape")
  app.settle()
  assert.equal(ctx.settings.advancedOpen, false)

  // 7. Resize to 120x36 + Help Guide + Quit
  app.resize(120, 36)
  app.press("?")
  app.settle()
  const helpScreen = app.screen().join("\n")
  assert.ok(helpScreen.includes("Empyrean Keymap & Quick Guide"), `Expected keymap dialog in:\n${helpScreen}`)
  app.press("escape")
  app.settle()
  app.press("q")
  assert.equal(stopped, true)
})

test("parseRadianceStats, needsMediumReasoning, and endpoint/OMH snippet builders behave cleanly", () => {
  const stats = parseRadianceStats({
    uptime_s: 42,
    startup_s: 19,
    in_flight: 1,
    running: 1,
    waiting: 0,
    kv_util: 0.25,
    kv_tokens_used: 16384,
    kv_tokens_total: 65536,
    kv_tokens_cached: 8192,
    prefix_hit_rate: 0.88,
    linear_hit_rate: 0.91,
    prefill_tps: 1450.5,
    decode_tps: 71.4,
    draft_accept: 0.64,
    total_requests: 5,
  })
  assert.ok(stats)
  assert.equal(stats.decodeTps, 71.4)
  assert.equal(stats.prefixHitRate, 0.88)
  assert.equal(stats.kvTokensUsed, 16384)
  assert.equal(parseRadianceStats(null), null)
  assert.equal(parseRadianceStats({ unrelated: 1 }), null)

  assert.equal(needsMediumReasoning("qwen38"), true)
  assert.equal(needsMediumReasoning("qwen3.8-27b-iq3r-s-v4"), true)
  assert.equal(needsMediumReasoning("gemma4-e4b"), false)
  assert.equal(needsMediumReasoning("qwen4-35b-a3b-iq6r"), false)

  const ctx = createAppContext()
  const cfg = {
    ...DEFAULT_USER_CONFIG,
    bindMode: "tailnet" as const,
    apiKey: "super-secret-token-xyz",
  }
  const tel = {
    ...ctx.telemetry,
    serverRunning: true,
    serverHost: "0.0.0.0",
    apiReady: true,
    serverTarget: "qwen38",
    loadedModelId: "qwen3.8-27b-iq3r-s-v4",
    tailscaleOnline: true,
    tailscaleIp: "100.64.0.10",
    tailscaleHost: "domain",
  }

  const info = buildEndpointInfo(cfg, tel)
  assert.equal(info.openAiBaseUrl, "http://100.64.0.10:8098/v1")
  assert.equal(info.anthropicMessagesUrl, "http://100.64.0.10:8098/v1/messages")
  assert.equal(info.dashboardUrl, "http://100.64.0.10:8098/")
  assert.equal(info.reasoningFlag, "--reasoning medium")
  assert.ok(info.remoteOmhCmd.includes("--reasoning medium"))
  assert.ok(info.localOmhCmd.includes("--reasoning medium"))

  const snippets = buildOmhConfigSnippets(cfg, tel)
  // The keyless posture law: loopback inference needs no key at all, so the local
  // yaml carries NO key_env — plumbing one would teach a dead requirement. The remote
  // yaml mentions it only as a commented escape hatch for tailnet-direct clients.
  const activeKeyEnv = (yaml: string) =>
    yaml.split("\n").some((line) => /^\s+key_env:/.test(line))
  assert.equal(activeKeyEnv(snippets.localYaml), false, "local must be keyless-clean")
  assert.equal(activeKeyEnv(snippets.remoteYaml), false, "remote key_env is a comment, never active")
  assert.ok(snippets.remoteYaml.includes("#   key_env: RADIANCE_API_KEY"), "the tailnet escape hatch stays documented")
  assert.ok(snippets.localYaml.includes("keyless"), "the local snippet must teach WHY no key is present")
  assert.ok(!snippets.localYaml.includes("super-secret-token-xyz"))
  assert.ok(!snippets.remoteYaml.includes("super-secret-token-xyz"))
})

test("Home shows live /stats, Share shows OpenAI/Anthropic/Dashboard URLs, Doctor & CLI help render cleanly", async () => {
  const ctx = createAppContext()
  ctx.telemetry.serverRunning = true
  ctx.telemetry.serverHost = "100.64.0.10"
  ctx.telemetry.apiReady = true
  ctx.telemetry.serverTarget = "qwen38"
  ctx.telemetry.loadedModelId = "qwen3.8-27b-iq3r-s-v4"
  ctx.telemetry.tailscaleOnline = true
  ctx.telemetry.tailscaleIp = "100.64.0.10"
  ctx.telemetry.tailscaleHost = "domain"
  ctx.telemetry.liveStats = {
    uptimeS: 20,
    startupS: 41,
    inFlight: 0,
    running: 0,
    waiting: 0,
    kvUtil: 0.25,
    kvTokensUsed: 16384,
    kvTokensTotal: 65536,
    kvTokensCached: 12000,
    prefixHitRate: 0.85,
    linearHitRate: 0,
    prefillTps: 1400,
    decodeTps: 74.2,
    draftAccept: 0.61,
    totalRequests: 3,
    ckptEvictionsStoreFull: 0,
    hitCutTokens: 0,
    requests: [],
    stallAlert: "",
  }

  const app = createTestApp({
    columns: 100,
    rows: 30,
    ...createRadTuiApp(ctx, { headless: true }),
  })
  app.settle()
  const modelsLiveScreen = app.screen().join("\n")
  assert.ok(modelsLiveScreen.includes("Speed 74.2 tok/s"), `Expected live speed in:\n${modelsLiveScreen}`)

  // Monitor tab displays KV %, prefix cache hit %, and Decode tok/s
  app.press("5")
  app.settle()
  const logsLiveScreen = app.screen().join("\n")
  assert.ok(logsLiveScreen.includes("KV 25%"))
  assert.ok(logsLiveScreen.includes("Prefix 85%"))
  assert.ok(logsLiveScreen.includes("Decode 74.2 tok/s"))

  ctx.userConfig.bindMode = "tailnet"
  app.press("2")
  app.settle()
  assert.equal(ctx.screen, "network")
  const netScreen = app.screen().join("\n")
  assert.ok(netScreen.includes("Live & Reachable"), `Expected Live & Reachable in:\n${netScreen}`)
  assert.ok(netScreen.includes("/v1/messages"), `Expected /v1/messages in:\n${netScreen}`)
  assert.ok(netScreen.includes("--reasoning medium"), `Expected --reasoning medium in:\n${netScreen}`)
  assert.ok(netScreen.includes("API Self-Test"), `Expected API Self-Test in:\n${netScreen}`)

  const checks = await runDoctorChecks(ctx.userConfig, ctx.telemetry)
  assert.ok(checks.length >= 8)
  for (const c of checks) {
    assert.ok(["pass", "warn", "fail"].includes(c.status))
  }

  assert.ok(formatHelpText().includes("empyrean doctor"))
  assert.ok(formatHelpText().includes("empyrean omh"))
  assert.ok(formatHelpText().includes("empyrean watch"))
  assert.ok(formatHelpText().includes("empyrean restart"))
  assert.ok(formatGuideText().includes("qwen4-35b-a3b-disciplined-i4r"))
  assert.ok(formatGuideText().includes("choose"))

  /* content assertion on the REAL script, not PATHS.serveScript: tests override the latter
   * with a no-op stub so no test can ever control a real server */
  const serveSh = readFileSync(join(PATHS.radianceRoot, "scripts", "rx9060xt-serve.sh"), "utf8")
  assert.ok(serveSh.includes("api-key-env: RADIANCE_API_KEY"))

  const normalStream = computeStreamStats(0, 100, 350, 20)
  assert.equal(normalStream.ttftMs, 100)
  assert.ok(normalStream.tokPerSec > 70 && normalStream.tokPerSec < 80)

  const sub20msFallback = computeStreamStats(0, 370, 371, 20)
  assert.ok(sub20msFallback.tokPerSec < 100)

  assert.equal(getLocalProbeHost("0.0.0.0"), "127.0.0.1")
  assert.equal(getLocalProbeHost("::"), "127.0.0.1")
  assert.equal(getLocalProbeHost("100.64.0.10"), "100.64.0.10")
  assert.equal(getLocalProbeHost("127.0.0.1"), "127.0.0.1")

  const localhostBound = buildEndpointInfo(
    { ...DEFAULT_USER_CONFIG, bindMode: "tailnet" },
    {
      ...ctx.telemetry,
      serverRunning: true,
      serverHost: "127.0.0.1",
      serverPort: 8098,
      tailscaleOnline: true,
      tailscaleIp: "100.64.0.10",
    },
  )
  assert.equal(localhostBound.isRemoteReachable, false)
  assert.ok(localhostBound.bindWarning.includes("127.0.0.1"))

  const tailnetBound = buildEndpointInfo(
    { ...DEFAULT_USER_CONFIG, bindMode: "localhost" },
    {
      ...ctx.telemetry,
      serverRunning: true,
      serverHost: "100.64.0.10",
      serverPort: 8098,
      tailscaleOnline: true,
      tailscaleIp: "100.64.0.10",
    },
  )
  assert.equal(tailnetBound.isRemoteReachable, true)
  assert.equal(tailnetBound.localBaseUrl, "http://100.64.0.10:8098/v1")
  assert.equal(tailnetBound.openAiBaseUrl, "http://100.64.0.10:8098/v1")
})

test("HF repo classification, download args, auto-convert planning, and Download TUI views render cleanly", () => {
  const recipes = discoverRecipes()

  // 1. Pre-built .rad repo skips conversion and places directly in radiance-rad
  const radIns = classifyRepoFiles(
    "StillDeadcode/minicpm5-2b-iq8r",
    [{ rfilename: "README.md" }, { rfilename: "minicpm5-2b-iq8r.rad" }],
    {},
    recipes,
    3267162112,
    false,
  )
  assert.equal(radIns.format, "rad")
  assert.equal(radIns.needsConvert, false)
  assert.equal(radIns.suggestedFile, "minicpm5-2b-iq8r.rad")
  const radPlan = buildDownloadPlan(radIns, {}, recipes)
  assert.equal(radPlan.autoConvert, false)
  assert.equal(radPlan.downloadDir, PATHS.defaultRadOutDir)
  assert.deepEqual(buildHfDownloadArgs(radPlan, true), [
    "download",
    "StillDeadcode/minicpm5-2b-iq8r",
    "minicpm5-2b-iq8r.rad",
    "--local-dir",
    PATHS.defaultRadOutDir,
    "--dry-run",
  ])

  // 2. HF Safetensors repo flags auto-convert and excludes duplicate .bin/.gguf/.onnx
  const hfIns = classifyRepoFiles(
    "google/gemma-4-E4B-it",
    [{ rfilename: "config.json" }, { rfilename: "model-00001-of-00002.safetensors" }],
    { model_type: "gemma4" },
    recipes,
    15 * 1024 ** 3,
    true,
  )
  assert.equal(hfIns.format, "hf")
  assert.equal(hfIns.needsConvert, true)
  assert.equal(hfIns.gated, true)
  assert.equal(hfIns.suggestedRecipe, "gemma4-e4b-bf16-w4a8.recipe")
  const hfPlan = buildDownloadPlan(hfIns, {}, recipes)
  assert.equal(hfPlan.autoConvert, true)
  const hfArgs = buildHfDownloadArgs(hfPlan, false)
  assert.ok(hfArgs.includes("*.gguf") && hfArgs.includes("--exclude"))

  // 3. Multi-GGUF repo (even if subdir bf16/fp8 safetensors exist) excludes mmproj and downloads only the selected quant
  const ggufIns = classifyRepoFiles(
    "AtomicChat/Qwen4-35B-A3B-Uncensored-GGUF",
    [
      { rfilename: "bf16/model-00001-of-00033.safetensors" },
      { rfilename: "mmproj-F16.gguf" },
      { rfilename: "Qwen4-35B-A3B-Uncensored-IQ3_S.gguf" },
      { rfilename: "Qwen4-35B-A3B-Uncensored-Q4_K_M.gguf" },
    ],
    {},
    recipes,
    30 * 1024 ** 3,
    false,
  )
  assert.equal(ggufIns.format, "gguf")
  assert.equal(ggufIns.needsConvert, true)
  assert.deepEqual(ggufIns.ggufFiles, [
    "Qwen4-35B-A3B-Uncensored-IQ3_S.gguf",
    "Qwen4-35B-A3B-Uncensored-Q4_K_M.gguf",
  ])
  assert.equal(ggufIns.suggestedFile, "Qwen4-35B-A3B-Uncensored-Q4_K_M.gguf")
  const ggufPlan = buildDownloadPlan(ggufIns, { selectedFile: ggufIns.suggestedFile }, recipes)
  assert.deepEqual(buildHfDownloadArgs(ggufPlan, false), [
    "download",
    "AtomicChat/Qwen4-35B-A3B-Uncensored-GGUF",
    "Qwen4-35B-A3B-Uncensored-Q4_K_M.gguf",
    "--local-dir",
    ggufPlan.downloadDir,
  ])

  // 4. Unknown repo
  const unkIns = classifyRepoFiles("someone/empty-repo", [{ rfilename: "README.md" }], {}, recipes)
  assert.equal(unkIns.format, "unknown")
  assert.equal(unkIns.needsConvert, false)

  // 5. Render Download wizard Step 1 & Step 2 at 100x30 cleanly in Hub tab
  const ctx = createAppContext()
  const app = createTestApp({
    columns: 100,
    rows: 30,
    ...createRadTuiApp(ctx, { headless: true }),
  })
  app.settle()
  app.press("4")
  app.settle()
  app.press("m") // fit -> convert
  app.press("m") // convert -> hf
  app.settle()
  assert.equal(ctx.screen, "hub")
  assert.equal(ctx.hub.mode, "hf")
  const step1 = app.screen().join("\n")
  assert.ok(step1.includes("Step 1 of 3"), `Expected Step 1 in:\n${step1}`)
  assert.ok(step1.includes("StillDeadcode/minicpm5-2b-iq8r"), `Expected curated repo in:\n${step1}`)

  applyInspectionResult(ctx.download, hfIns, ctx.userConfig)
  app.press("c") // cycle ctx triggers redraw
  app.settle()
  const step2 = app.screen().join("\n")
  assert.ok(step2.includes("Will Auto-Convert After Download"), `Expected auto-convert banner in:\n${step2}`)
  assert.ok(step2.includes("gemma4-e4b-bf16-w4a8.recipe"), `Expected matched recipe in:\n${step2}`)
})

test("parseRadianceStats detects stalls/evictions, generateSystemdUnit renders clean unit, and Home/Logs render alerts & filtering", () => {
  const blocked = parseRadianceStats({
    uptime_s: 300,
    startup_s: 12,
    in_flight: 2,
    running: 1,
    waiting: 1,
    kv_util: 0.56,
    kv_tokens_used: 36759,
    kv_tokens_total: 65536,
    kv_tokens_cached: 12000,
    prefix_hit_rate: 0.72,
    linear_hit_rate: 0.9,
    prefill_tps: 1200,
    decode_tps: 60.7,
    draft_accept: 0.5,
    total_requests: 31,
    ckpt_evictions: { store_full: 115 },
    hit_cut_tokens: 60484,
    requests: [
      { id: 29, state: "decode", prompt: 10098, output: 14390, max: 16384, age_s: 252, ttft_s: 2.1, tps: 60.7 },
      { id: 31, state: "waiting", prompt: 26661, output: 0, max: 4096, age_s: 240, ttft_s: 0, tps: 0 },
    ],
  })
  assert.ok(blocked)
  assert.equal(blocked.ckptEvictionsStoreFull, 115)
  assert.equal(blocked.hitCutTokens, 60484)
  assert.equal(blocked.requests.length, 2)
  assert.ok(blocked.stallAlert.includes("Queue blocked: req #31 waiting 240s"))

  const longGen = parseRadianceStats({
    uptime_s: 260,
    in_flight: 1,
    running: 1,
    waiting: 0,
    kv_tokens_total: 65536,
    requests: [{ id: 29, state: "decode", prompt: 10098, output: 5000, max: 16384, age_s: 130, ttft_s: 2, tps: 60.5 }],
  })
  assert.ok(longGen)
  assert.ok(longGen.stallAlert.includes("Long generation: req #29 at 5000 tok"))

  const unit = generateSystemdUnit({ preset: "qwen38", bindFlag: "--tailnet", port: 8098 })
  assert.ok(unit.includes("Type=forking"))
  assert.ok(unit.includes(`PIDFile=${PATHS.pidFile}`))
  assert.ok(unit.includes(`ExecStart=/usr/bin/env node --no-warnings ${join(PATHS.appRoot, "src", "index.ts")} start qwen38 --tailnet --port 8098`))
  assert.ok(unit.includes(`ExecStop=/usr/bin/env node --no-warnings ${join(PATHS.appRoot, "src", "index.ts")} stop`))
  assert.ok(unit.includes(`EnvironmentFile=-${PATHS.envFile}`))
  assert.ok(unit.includes("TimeoutStartSec=180"))
  assert.ok(unit.includes("TimeoutStopSec=150"))

  const fleet = parseFleetStatus({
    version: "2.0.0",
    uptime_s: 120,
    models: [
      { id: "qwen3.8-27b-iq3r-s-v4", state: "cold", in_flight: 0, waiting: 0, aliases: ["default", "qwen38"] },
      { id: "qwen3.8-27b-iq3r-s-v4:lora", adapter: true, state: "cold" },
      { id: "gemma4-e4b-w4a8", state: "resident", in_flight: 1, waiting: 0, aliases: ["fast"] },
    ],
  })
  assert.ok(fleet)
  assert.equal(fleet.models.length, 2)
  assert.equal(fleet.models[0]?.aliases[0], "default")
  assert.equal(fleet.models[1]?.state, "resident")

  const serveJson = JSON.stringify({
    Web: {
      "box.example.ts.net:443": { Handlers: { "/": { Proxy: "http://127.0.0.1:8081" } } },
      "box.example.ts.net:8443": { Handlers: { "/": { Proxy: "http://127.0.0.1:8098" } } },
    },
  })
  assert.equal(parseTailscaleServeHttpsUrl(serveJson, 8098), "https://box.example.ts.net:8443")
  assert.equal(parseTailscaleServeHttpsUrl(serveJson, 8081), "https://box.example.ts.net")
  assert.equal(parseTailscaleServeHttpsUrl(serveJson, 9999), "")

  const tlsInfo = buildEndpointInfo(DEFAULT_USER_CONFIG, {
    ...createAppContext().telemetry,
    serverRunning: true,
    serverHost: "127.0.0.1",
    serverPort: 8098,
    tailscaleOnline: true,
    tailscaleDnsName: "box.example.ts.net",
    tailscaleHttpsUrl: "https://box.example.ts.net:8443",
  })
  assert.equal(tlsInfo.isRemoteReachable, true)
  assert.equal(tlsInfo.bindWarning, "")
  assert.equal(tlsInfo.openAiBaseUrl, "https://box.example.ts.net:8443/v1")
  assert.equal(tlsInfo.httpsTailnetBaseUrl, "https://box.example.ts.net:8443/v1")

  const presets = discoverPresets()
  assert.equal(presets[0]?.id, "qwen4-35b-a3b-disciplined-i4r") /* priority 10 sorts first in the canonical fixture-era */
  assert.equal(presets.some((p) => p.id === "fleet"), false)

  const sampleLog = [
    "I server listening on 0.0.0.0:8098",
    "W req 28 refused: unknown reasoning_effort 'high'",
    "E model load hiccup",
    "I req 29 finished ok (14390 tok)",
  ]
  assert.equal(filterLogLines(sampleLog, "all").length, 4)
  assert.equal(filterLogLines(sampleLog, "errors").length, 2)
  assert.equal(filterLogLines(sampleLog, "requests").length, 1)

  const ctx = createAppContext()
  ctx.telemetry.serverRunning = true
  ctx.telemetry.apiReady = true
  ctx.telemetry.serverTarget = "qwen38"
  ctx.telemetry.loadedModelId = "qwen3.8-27b-iq3r-s-v4"
  ctx.telemetry.liveStats = blocked
  ctx.logs.logLines = sampleLog

  const app = createTestApp({
    columns: 100,
    rows: 30,
    ...createRadTuiApp(ctx, { headless: true }),
  })
  app.settle()

  // Press '5' -> Monitor & Logs tab
  app.press("5")
  app.settle()
  assert.equal(ctx.screen, "logs")
  const logsAll = app.screen().join("\n")
  assert.ok(logsAll.includes("Live GPU & Decode History"), `Expected GPU history in:\n${logsAll}`)
  assert.ok(logsAll.includes("Live Queue & Stall Alert"))
  assert.ok(logsAll.includes("Ckpt Evict 115"))
  assert.ok(logsAll.includes("[Filter: All]"))

  app.press("f")
  app.settle()
  assert.equal(ctx.logs.logFilter, "errors")
  assert.ok(app.screen().join("\n").includes("[Filter: Errors & 400s]"))

  app.press("f")
  app.settle()
  assert.equal(ctx.logs.logFilter, "requests")
  assert.ok(app.screen().join("\n").includes("[Filter: Requests]"))
})

test("Fleet switcher, dynamic fleet.yaml parsing, model filter, live HF feed rendering, and CLI parity work cleanly", () => {
  const fleetYaml = parseFleetYamlModels(PATHS.fleetYaml)
  assert.ok(fleetYaml.length >= 4)
  assert.ok(fleetYaml.some((e) => e.id === "qwen3.8-27b-iq3r-s-v4"))
  /* operator posture 2026-12-20: aliases are deprecated system-wide — you run what you
   * choose, and every model's only name is its canonical one. This assertion reads the
   * PRODUCTION fleet.yaml explicitly (never the fixture): it is the standing guard of
   * that deprecation, and it is deliberately an integration test. */
  const productionYaml = parseFleetYamlModels(join(PATHS.radianceRoot, "deploy", "rx9060xt", "fleet.yaml"))
  assert.equal(productionYaml.filter((e) => e.aliases.length > 0).length, 0, "aliases are deprecated: production fleet.yaml must carry none")

  const ctx = createAppContext()
  ctx.telemetry.serverRunning = true
  ctx.telemetry.apiReady = true
  ctx.telemetry.serverTarget = "fleet"
  ctx.telemetry.loadedModelId = "qwen3.8-27b-iq3r-s-v4"
  ctx.telemetry.fleet = {
    version: "2.9.0",
    uptimeS: 42,
    models: [
      { id: "qwen3.8-27b-iq3r-s-v4", state: "resident", inFlight: 0, waiting: 0, aliases: ["default", "qwen38"], placement: "vram" },
      { id: "gemma4-e4b-w4a8", state: "cold", inFlight: 0, waiting: 0, aliases: ["fast", "gemma4"], placement: "vram" },
    ],
  }

  // Model filter narrows dynamically; real models only (no fake "fleet" entry)
  const visibleAll = getVisiblePresets(ctx.models)
  assert.equal(visibleAll.some((p) => p.id === "fleet"), false)
  ctx.models.filterQuery = "gemma4"
  const filtered = getVisiblePresets(ctx.models)
  assert.ok(filtered.some((p) => p.id === "gemma4-e4b-w4a8"))
  assert.equal(filtered.some((p) => p.id === "qwen3.8-27b-iq3r-s-v4"), false)
  ctx.models.filterQuery = ""

  const app = createTestApp({
    columns: 100,
    rows: 30,
    ...createRadTuiApp(ctx, { headless: true }),
  })
  app.settle()
  assert.equal(ctx.screen, "models")
  const modelsScreen = app.screen().join("\n")
  assert.ok(modelsScreen.includes("Models ("), `Expected Models title:\n${modelsScreen}`)
  assert.ok(!modelsScreen.includes("Paid-API"))
  assert.ok(!modelsScreen.includes("Fleet Mode"))
  assert.ok(modelsScreen.includes("[LIVE]"), `Expected [LIVE] badge:\n${modelsScreen}`)
  assert.ok(modelsScreen.includes("[STANDBY]"), `Expected [STANDBY] badge:\n${modelsScreen}`)
  assert.ok(!modelsScreen.includes("Another model is already running"))

  // Enter on resident Qwen 3.8 opens Chat directly instead of blocking
  app.press("enter")
  app.settle()
  assert.equal(ctx.screen, "chat")

  // Live HF feed rendering & help text parity (Alt+4 Hub -> m x2 switches fit -> convert -> HF)
  ctx.download.feedLoaded = true
  ctx.download.feedTab = "gguf"
  ctx.download.feedItems = [
    { id: "org/example-gguf-model", likes: 42, downloads: 1200, isRadiance: false, tags: ["gguf"], formatHint: "gguf" },
  ]
  app.press("ctrl+4")
  app.settle()
  app.press("m")
  app.press("m")
  app.settle()
  assert.equal(ctx.screen, "hub")
  assert.equal(ctx.hub.mode, "hf")
  const dlScreen = app.screen().join("\n")
  assert.ok(dlScreen.includes("[GGUF · raw]"), `Expected [GGUF · raw] in:\n${dlScreen}`)
  assert.ok(dlScreen.includes("org/example-gguf-model"))

  assert.ok(formatHelpText().includes("empyrean models"))
  assert.ok(formatHelpText().includes("empyrean tunnel"))
  assert.ok(formatHelpText().includes("empyrean autotune"))
  assert.ok(!formatHelpText().includes("Paid-API"))
  assert.ok(formatGuideText().includes("autotune"))
  assert.ok(!formatGuideText().includes("Paid-API"))
})

test("LAN mode is not hijacked by Tailscale HTTPS, recipes parse $CALIB/--set flags cleanly, and Convert filters incompatible models", () => {
  const ctx = createAppContext()
  const lanInfo = buildEndpointInfo(
    { ...DEFAULT_USER_CONFIG, bindMode: "lan" },
    {
      ...ctx.telemetry,
      serverRunning: true,
      serverHost: "0.0.0.0",
      serverPort: 8098,
      lanIp: "192.0.2.50",
      tailscaleOnline: true,
      tailscaleIp: "100.64.0.10",
      tailscaleDnsName: "box.example.ts.net",
      tailscaleHttpsUrl: "https://box.example.ts.net:8443",
    },
  )
  assert.equal(lanInfo.host, "192.0.2.50")
  assert.equal(lanInfo.openAiBaseUrl, "http://192.0.2.50:8098/v1")
  assert.equal(lanInfo.isRemoteReachable, true)

  const lanSnippets = buildOmhConfigSnippets(
    { ...DEFAULT_USER_CONFIG, bindMode: "lan" },
    {
      ...ctx.telemetry,
      serverRunning: true,
      serverHost: "0.0.0.0",
      serverPort: 8098,
      lanIp: "192.0.2.50",
      tailscaleOnline: true,
      tailscaleIp: "100.64.0.10",
      tailscaleHttpsUrl: "https://box.example.ts.net:8443",
    },
  )
  assert.ok(lanSnippets.remoteYaml.includes("base_url: http://192.0.2.50:8098/v1"))
  assert.ok(lanSnippets.remoteYaml.includes("(LAN)"))

  const recipes = discoverRecipes()
  const sparkCalib = recipes.find((r) => r.name === "spark-x26-4b-iq8r.recipe")
  assert.equal(sparkCalib?.requiresCalib, true)
  const gemmaRec = recipes.find((r) => r.name === "gemma4-e4b-bf16-w4a8.recipe")
  assert.ok(gemmaRec?.requiredSetFlags?.includes("quantization_config.quant_method=compressed-tensors"))

  const convArgs = buildConvertArgs({
    sourcePath: "/mock/gemma-4-E4B-it",
    outputPath: "/tmp/out.rad",
    recipePath: gemmaRec?.path ?? "",
    maxCtx: 65536,
    setFlags: gemmaRec?.requiredSetFlags,
    quantFlags: ["*.weight=cast:dtype=bf16"],
  })
  assert.ok(convArgs.includes("--set"))
  assert.ok(convArgs.includes("quantization_config.quant_method=compressed-tensors"))
  assert.ok(convArgs.includes("--quant"))
  assert.ok(convArgs.includes("*.weight=cast:dtype=bf16"))

  const cCtx = createAppContext()
  cCtx.convert.sources = [
    {
      id: "/mock/good-hf",
      name: "gemma-4-E4B-it",
      kind: "hf",
      path: "/mock/good-hf",
      sizeBytes: 15 * 1024 ** 3,
      modelType: "gemma4",
      suggestedRecipe: "gemma4-e4b-bf16-w4a8.recipe",
      compatNote: "Ready",
      compatible: true,
    },
    {
      id: "/mock/bad.gguf",
      name: "bad-unsupported.gguf",
      kind: "gguf",
      path: "/mock/bad.gguf",
      sizeBytes: 12 * 1024 ** 3,
      modelType: "gemma4",
      suggestedRecipe: "(pack-as-is)",
      compatNote: "Unsupported",
      compatible: false,
      incompatibleReason: "Radiance cannot convert gemma4 GGUF",
    },
  ]
  cCtx.convert.selectedSourceId = "/mock/good-hf"
  const app = createTestApp({
    columns: 100,
    rows: 30,
    ...createRadTuiApp(cCtx, { headless: true }),
  })
  app.settle()
  // Go to Hub -> [m] Convert Step 1: default hides incompatible source, [u] shows it
  app.press("4")
  app.settle()
  app.press("m")
  app.settle()
  assert.equal(cCtx.screen, "hub")
  assert.equal(cCtx.hub.mode, "convert")
  let convScreen = app.screen().join("\n")
  assert.ok(convScreen.includes("gemma-4-E4B-it"))
  assert.ok(!convScreen.includes("bad-unsupported.gguf"))
  app.press("u")
  app.settle()
  convScreen = app.screen().join("\n")
  assert.ok(convScreen.includes("bad-unsupported.gguf"))
})

test("CLI help & subcommand dispatch support empyrean-tui tunnel and empyrean-tui fit", async () => {
  const help = formatHelpText()
  assert.ok(help.includes("empyrean tunnel status"))
  assert.ok(help.includes("empyrean tunnel serve"))
  assert.ok(help.includes("tunnel serve|connect|stop"))
  assert.ok(help.includes("empyrean fit"))
  assert.ok(help.includes("--raw"))
  const helpRes = await dispatchCliSubcommand(["--help"], DEFAULT_USER_CONFIG)
  assert.equal(helpRes.handled, true)
  assert.equal(helpRes.exitCode, 0)
  const fitRes = await dispatchCliSubcommand(["fit", "--perfect", "--json"], DEFAULT_USER_CONFIG)
  assert.equal(fitRes.handled, true)
  assert.equal(fitRes.exitCode, 0)
  const rawFitRes = await dispatchCliSubcommand(["fit", "--raw", "--json"], DEFAULT_USER_CONFIG)
  assert.equal(rawFitRes.handled, true)
  assert.equal(rawFitRes.exitCode, 0)
})

test("llmfit scoring engine scores 35+ official Radiance repos + local convert recipes cleanly", () => {
  assert.ok(OFFICIAL_RADIANCE_HF_CATALOG.length >= 25, `expected >= 25 repos, got ${OFFICIAL_RADIANCE_HF_CATALOG.length}`)
  const hw = detectHardwareProfile()
  assert.ok(hw.vramTotalGiB > 8)

  const denseFit = scoreModelFit(
    {
      sizeGiB: 12.1,
      totalParamsB: 27,
      activeParamsB: 27,
      isMoe: false,
      format: "IQR-V4",
      drafter: "DFlash2",
      modelMaxCtx: 131072,
      targetCtx: 65536,
      compatible: true,
    },
    { ...hw, vramTotalGiB: 15.92, ramTotalGiB: 31.3, ramFreeGiB: 24.0 },
  )
  assert.equal(denseFit.runMode, "GPU")
  assert.equal(denseFit.fitLevel, "Perfect")
  assert.ok(denseFit.score > 75)

  const moeFit = scoreModelFit(
    {
      sizeGiB: 25.0,
      totalParamsB: 35,
      activeParamsB: 3.1,
      isMoe: true,
      format: "IQ6R",
      drafter: "DFlash2",
      modelMaxCtx: 131072,
      targetCtx: 65536,
      compatible: true,
    },
    { ...hw, vramTotalGiB: 15.92, ramTotalGiB: 31.3, ramFreeGiB: 24.0 },
  )
  assert.equal(moeFit.runMode, "MoE")
  assert.equal(moeFit.fitLevel, "Good")

  const giantFit = scoreModelFit(
    {
      sizeGiB: 63.0,
      totalParamsB: 120,
      activeParamsB: 5.1,
      isMoe: true,
      format: "IQ4R-V4",
      drafter: "none",
      modelMaxCtx: 131072,
      targetCtx: 65536,
      compatible: true,
    },
    { ...hw, vramTotalGiB: 15.92, ramTotalGiB: 31.3, ramFreeGiB: 24.0 },
  )
  assert.equal(giantFit.fitLevel, "Too Tight")

  const recipes = discoverRecipes()
  const catalog = buildUnifiedFitCatalog({
    hw,
    presets: discoverPresets(),
    convertSources: [
      {
        id: "/mock/gemma-4-31B-it",
        name: "gemma-4-31B-it",
        kind: "hf",
        path: "/mock/gemma-4-31B-it",
        sizeBytes: 62 * 1024 ** 3,
        modelType: "gemma4",
        suggestedRecipe: "gemma4-31b-dense-bf16-q8-df.recipe",
        compatNote: "Ready",
        compatible: true,
      },
    ],
    recipes,
    scorecard: [],
    targetCtx: 65536,
  })
  const localConv = catalog.find((e) => e.sourceKind === "local-convert")
  assert.ok(localConv)
  const preview = buildRadConvertCommandPreview(localConv, {
    recipeName: "gemma4-31b-dense-bf16-q8-df.recipe",
    maxCtx: 65536,
    draftModel: "/srv/models/hf/z-lab/gemma-4-31B-it-DFlash",
  })
  assert.ok(preview.includes("rad-convert /mock/gemma-4-31B-it"))
  assert.ok(preview.includes("--recipe data/recipes/gemma4-31b-dense-bf16-q8-df.recipe"))
  assert.ok(preview.includes("--draft-model /srv/models/hf/z-lab/gemma-4-31B-it-DFlash"))

  const hfSorted = filterAndSortFitRows(catalog, {
    fitFilter: "perfect",
    sortMode: "tps",
    categoryFilter: "rad-hf",
    showIncompatible: false,
    query: "",
  })
  assert.ok(hfSorted.length >= 5)
  assert.ok(hfSorted[0]!.estTps >= hfSorted[1]!.estTps)
})

test("auto-tuning lifts fit score, cuts VRAM via QSA/KV/vision offload, and toggles via [a] in Tab 4", () => {
  const hw = { ...detectHardwareProfile(), vramTotalGiB: 15.92, ramTotalGiB: 31.3, ramFreeGiB: 24.0 }
  const dualQwen4 = computeDualFit(
    {
      sizeGiB: 17.5,
      totalParamsB: 35,
      activeParamsB: 3.1,
      isMoe: true,
      format: "IQ6R",
      drafter: "DFlash2",
      modelMaxCtx: 131072,
      targetCtx: 65536,
      compatible: true,
      hasVision: true,
      supportsKvStreaming: true,
    },
    hw,
    true,
  )
  assert.ok(dualQwen4.scoreDelta > 0, `expected positive scoreDelta, got ${dualQwen4.scoreDelta}`)
  assert.ok(dualQwen4.vramSavedGiB > 0, `expected positive vramSavedGiB, got ${dualQwen4.vramSavedGiB}`)
  assert.ok(dualQwen4.appliedTechniques.includes("QSA kv-resident:8192"))
  assert.ok(dualQwen4.appliedTechniques.includes("Vision→RAM"))

  const tunedCat = buildUnifiedFitCatalog({
    hw,
    presets: [],
    convertSources: [],
    recipes: [],
    scorecard: [],
    targetCtx: 65536,
    tunedMode: true,
  })
  const rawCat = buildUnifiedFitCatalog({
    hw,
    presets: [],
    convertSources: [],
    recipes: [],
    scorecard: [],
    targetCtx: 65536,
    tunedMode: false,
  })
  const tunedEntry = tunedCat.find((e) => e.id === "hf:gostar77/qwen4-35b-a3b-iq6r-df2")
  const rawEntry = rawCat.find((e) => e.id === "hf:gostar77/qwen4-35b-a3b-iq6r-df2")
  assert.ok(tunedEntry && rawEntry)
  assert.ok(tunedEntry.score > rawEntry.score)
  assert.equal(rawEntry.appliedTechniques.length, 0)

  const ctx = createAppContext()
  ctx.telemetry = {
    ...ctx.telemetry,
    vramTotalBytes: 15.92 * 1024 ** 3,
    ramTotalBytes: 31.3 * 1024 ** 3,
    ramFreeBytes: 24 * 1024 ** 3,
  }
  const app = createTestApp({
    columns: 120,
    rows: 34,
    ...createRadTuiApp(ctx, { headless: true }),
  })
  app.settle()
  app.press("4")
  app.settle()
  assert.equal(ctx.hub.mode, "fit")
  assert.equal(ctx.hub.tunedMode, true)
  assert.ok(app.screen().join("\n").includes("Tune:AUTO"))

  app.press("a")
  app.settle()
  assert.equal(ctx.hub.tunedMode, false)
  const rawScreen = app.screen().join("\n")
  assert.ok(rawScreen.includes("Tune:RAW"))
  // Inspector should still display true tuned target mode/fit in RAW mode
  assert.ok(rawScreen.includes("-> Tuned:"))
})

test("dogfood regressions: modals, stopped chat nav, HF hub hints, fit normalization, preset slugs, and 80x24 layout", () => {
  // 1. Slug IDs in discoverPresets (no raw filesystem path IDs)
  const presets = discoverPresets()
  for (const p of presets) {
    assert.ok(!p.id.startsWith("/"), `preset id should be slug, got ${p.id}`)
  }

  // 2. Short Vallum pin helper compacts 6.5KB pins cleanly
  const longPin = `vallum1:0007:${"a1b2c3d4".repeat(400)}`
  const shortPin = formatShortVallumPin(longPin)
  assert.ok(shortPin.includes("...") && shortPin.length < 70)

  // 3. fit normalization, HF->BF16, LFM-3 params, and allowMmapPaged MoE
  const hw = { ...detectHardwareProfile(), vramTotalGiB: 15.92, ramTotalGiB: 31.3, ramFreeGiB: 24.0 }
  const pagedMoe = scoreModelFit(
    {
      sizeGiB: 67.2,
      totalParamsB: 35,
      activeParamsB: 3.1,
      isMoe: true,
      format: "IQ6R",
      drafter: "DFlash2",
      modelMaxCtx: 131072,
      targetCtx: 65536,
      compatible: true,
      measuredDecodeMid: 45.5,
      allowMmapPaged: true,
    },
    hw,
  )
  assert.equal(pagedMoe.runMode, "MoE")
  assert.equal(pagedMoe.fitLevel, "Marginal")
  assert.ok(pagedMoe.appliedTechniques.includes("mmap-paged"))

  const cat = buildUnifiedFitCatalog({
    hw,
    presets: [],
    convertSources: [
      {
        id: "/mock/LFM-3-Coder-Claude-Distill",
        name: "LFM-3-Coder-Claude-Distill",
        kind: "hf",
        path: "/mock/LFM-3-Coder-Claude-Distill",
        sizeBytes: 3.2 * 1024 ** 3,
        modelType: "lfm2",
        suggestedRecipe: "lfm3-1.7b-bf16-iq8r.recipe",
        compatNote: "Ready",
        compatible: true,
      },
      {
        id: "/mock/Spark-X2.6-4B-Blender",
        name: "Spark-X2.6-4B-Blender",
        kind: "hf",
        path: "/mock/Spark-X2.6-4B-Blender",
        sizeBytes: 7.7 * 1024 ** 3,
        modelType: "spark",
        suggestedRecipe: "(pack-as-is)",
        compatNote: "Ready",
        compatible: true,
      },
    ],
    recipes: discoverRecipes(),
    scorecard: [],
    targetCtx: 65536,
  })
  const lfmRow = cat.find((r) => r.name === "LFM-3-Coder-Claude-Distill")
  const sparkRow = cat.find((r) => r.name === "Spark-X2.6-4B-Blender")
  assert.equal(lfmRow?.paramsLabel, "1.7B")
  assert.equal(sparkRow?.format, "HF→BF16")
  const qwen4Matches = filterAndSortFitRows(cat, {
    fitFilter: "all",
    sortMode: "score",
    categoryFilter: "all",
    showIncompatible: true,
    query: "qwen4",
  })
  assert.ok(qwen4Matches.length >= 2)

  // 4. Interactive TUI regression checks at 120x34
  const ctx = createAppContext()
  ctx.telemetry.apiReady = false
  ctx.telemetry.serverRunning = false
  const app = createTestApp({
    columns: 120,
    rows: 34,
    ...createRadTuiApp(ctx, { headless: true }),
  })
  app.settle()

  // Advanced Launch Options modal handles b/c/k and closes on a
  const bind0 = ctx.userConfig.bindMode
  const ctx0 = ctx.userConfig.ctxOverride
  const kv0 = ctx.userConfig.kvOverride
  app.press("a")
  app.settle()
  assert.equal(ctx.models.advancedOpen, true)
  app.press("b")
  app.press("c")
  app.press("k")
  app.settle()
  assert.notEqual(ctx.userConfig.bindMode, bind0)
  assert.notEqual(ctx.userConfig.ctxOverride, ctx0)
  assert.notEqual(ctx.userConfig.kvOverride, kv0)
  assert.equal(ctx.models.advancedOpen, true)
  app.press("a")
  app.settle()
  assert.equal(ctx.models.advancedOpen, false)

  // Help modal closes on ?
  app.press("?")
  app.settle()
  assert.equal(ctx.helpOpen, true)
  assert.ok(!app.screen().join("\n").includes("Vallum PQC     :  Suite 0x0007 (decaf448 + sntrup761 + HQC-128) via native radco…"))
  app.press("?")
  app.settle()
  assert.equal(ctx.helpOpen, false)

  // Stopped Chat tab does not trap 1-6 navigation
  app.press("3")
  app.settle()
  assert.equal(ctx.screen, "chat")
  app.press("4")
  app.settle()
  assert.equal(ctx.screen, "hub")

  // Tab 4 HF Hub uses [f] Feed (not 1/2/3)
  app.press("m")
  app.press("m")
  app.settle()
  assert.equal(ctx.hub.mode, "hf")
  const hfScreen = app.screen().join("\n")
  assert.ok(hfScreen.includes("[f] Feed:"))
  assert.ok(!hfScreen.includes("[1:Live .rad"))

  // Vallum subview: [v] enters, [v] exits back cleanly without launching server
  app.press("2")
  app.settle()
  assert.equal(ctx.screen, "network")
  app.press("v")
  app.settle()
  assert.equal(ctx.network.subview, "vallum")
  assert.ok(app.screen().join("\n").includes("[s] Start/Stop PQC Server"))
  app.press("v")
  app.settle()
  assert.equal(ctx.network.subview, "access")

  // 5. 80x24 narrow terminal check: all 6 compact tabs visible, footer uncorrupted
  const narrowCtx = createAppContext()
  const narrowApp = createTestApp({
    columns: 80,
    rows: 24,
    ...createRadTuiApp(narrowCtx, { headless: true }),
  })
  narrowApp.settle()
  const narrowLines = narrowApp.screen()
  const narrowText = narrowLines.join("\n")
  assert.ok(narrowText.includes("[1]Models"))
  assert.ok(narrowText.includes("[5]Monitor"))
  assert.ok(narrowText.includes("[6]Settings"))
  assert.ok(narrowLines[23]!.includes("ctrl+k commands"), `Expected intact footer at 80x24, got: ${narrowLines[23]}`)

  // 6. canUseNativeFleetForPreset honors fleet.yaml when ctxOverride === preset.ctx (default 65536)
  const fleetPreset = presets.find((p) => p.inFleet && p.fleetId && p.ctx === 65536)
  if (fleetPreset) {
    assert.equal(canUseNativeFleetForPreset(fleetPreset, { ...DEFAULT_USER_CONFIG, ctxOverride: 65536 }), true)
    assert.equal(canUseNativeFleetForPreset(fleetPreset, { ...DEFAULT_USER_CONFIG, ctxOverride: 32768 }), false)
    assert.equal(canUseNativeFleetForPreset(fleetPreset, { ...DEFAULT_USER_CONFIG, ctxOverride: 65536 }, ["--ctx", "65536"]), false)
  }
})

function readStubLog(): string {
  try {
    return readFileSync("/tmp/radtui-stub-serve.log", "utf8")
  } catch {
    return ""
  }
}

function resetStubLog() {
  try {
    writeFileSync("/tmp/radtui-stub-serve.log", "")
  } catch {
    /* the log simply does not exist yet */
  }
}

test("activating a model never stops an unidentified server (the fleet-killer regression)", async () => {
  /* 2026-12-17: a server started outside empyrean-tui, probed with a missing/unauthorized key,
   * yields fleet=null — which the switch logic misread as "single-model server" and STOPPED
   * it on any model click. The guard: no identification (serverTarget/loadedModelId) plus no
   * working API means refuse, never stop. Asserted against the stub control plane: the test
   * proves what the serve script was or was not asked to do, without touching a real server. */
  resetStubLog()
  const ctx = createAppContext()
  ctx.userConfig.port = 1
  ctx.telemetry.serverRunning = true
  ctx.telemetry.serverHost = "127.0.0.1"
  ctx.telemetry.serverPort = 1
  ctx.telemetry.authRequired = true
  ctx.telemetry.apiReady = false
  ctx.telemetry.serverTarget = ""
  ctx.telemetry.loadedModelId = ""
  ctx.telemetry.fleet = null
  const app = createTestApp({
    columns: 120,
    rows: 34,
    ...createRadTuiApp(ctx, { headless: true, mouse: true }),
  })
  app.settle()

  const preset = ctx.models.presets.find((p) => p.id === "qwen3.8-27b-iq3r-s-v4") ?? ctx.models.presets[0]
  assert.ok(preset, "library fixture must contain a preset")
  ctx.models.selectedId = preset.id
  app.settle()
  app.press("s")
  app.settle()

  const text = app.screen().join("\n")
  /* the one-plane law made this invariant structural: a fleet-native row has no destructive
   * path at all — activation only teaches. The pin is the strongest form: the control-plane
   * log stays EMPTY, no stop and no start, whatever the auth state. */
  assert.ok(
    text.includes("API key is missing or unauthorized"),
    `auth-blind activation must name the key problem, got:\n${text}`,
  )
  assert.equal(
    readStubLog(),
    "",
    `nothing may reach the control plane for an unidentified server, stub log: ${readStubLog()}`,
  )

  /* even when the running server is identified as a scratch server, a fleet-native row never
   * auto-stops it: production recovery is the deliberate sequence, taught — not performed. */
  resetStubLog()
  ctx.telemetry.serverTarget = "someothermodel"
  ctx.models.selectedId = preset.id
  app.settle()
  app.press("s")
  app.settle()
  const identified = app.screen().join("\n")
  assert.ok(
    identified.includes("scratch server occupies the port"),
    `an identified scratch server must be named truthfully, got:\n${identified}`,
  )
  assert.equal(
    readStubLog(),
    "",
    `fleet-native rows never auto-stop even an identified scratch server, stub log: ${readStubLog()}`,
  )
})

function appWithTelemetry(mutate: (ctx: ReturnType<typeof createAppContext>) => void) {
  const ctx = createAppContext()
  /* Activation tests exercise control-plane branching, never a real fleet API: port 1 fails
   * closed even when a test leaves serverRunning true. Individual mutations may override it
   * only when they run their own loopback stub server. */
  ctx.telemetry.serverPort = 1
  ctx.userConfig.port = 1
  mutate(ctx)
  const app = createTestApp({
    columns: 120,
    rows: 34,
    ...createRadTuiApp(ctx, { headless: true, mouse: true }),
  })
  app.settle()
  return { ctx, app }
}

function selectAndStart(ctx: ReturnType<typeof createAppContext>, app: ReturnType<typeof createTestApp>) {
  const preset = ctx.models.presets.find((p) => p.id === "qwen3.8-27b-iq3r-s-v4") ?? ctx.models.presets[0]
  ctx.models.selectedId = preset!.id
  app.settle()
  app.press("s")
  app.settle()
}

test("fleet-native activation with no server starts the systemd fleet, never the serve script", async () => {
  /* 2026-12-19 production incident: this path used rx9060xt-serve.sh directly, raced the
   * service's own restart generation, deleted the shared pid/meta files, and left a live but
   * unmanaged loopback-only engine. The assertion is control-plane truth: systemctl receives
   * the start, and no serve-start invocation reaches the stub log. Port 1 makes the follow-on
   * choose probe fail closed instead of touching any real fleet. */
  const dir = mkdtempSync(join(tmpdir(), "radtui-fleet-start-"))
  const log = join(dir, "control-plane.log")
  const previousLog = process.env.RADTUI_STUB_LOG
  process.env.RADTUI_STUB_LOG = log
  try {
    const { ctx, app } = appWithTelemetry((c) => {
      c.userConfig.port = 1
      c.telemetry.serverRunning = false
      c.telemetry.serverPort = 0
      c.telemetry.fleet = null
    })
    selectAndStart(ctx, app)
    let text = ""
    for (let i = 0; i < 30; i++) {
      try {
        text = readFileSync(log, "utf8")
      } catch {
        text = ""
      }
      if (text.includes("--user start empyrean-fleet.service")) break
      await new Promise((r) => setTimeout(r, 100))
    }
    assert.ok(
      text.includes("--user start empyrean-fleet.service"),
      `expected systemctl start of the supervised fleet, got control-plane log: ${text || "(empty)"}`,
    )
    assert.equal(
      /^serve start/m.test(text),
      false,
      `fleet-native activation must never spawn the unsupervised serve script, got: ${text}`,
    )
  } finally {
    if (previousLog === undefined) delete process.env.RADTUI_STUB_LOG
    else process.env.RADTUI_STUB_LOG = previousLog
  }
})

test("blind-stop guard: unidentified server with dead API (no auth involved) also refuses", () => {
  /* the guard's remaining teeth live in the scratch-row path: rows the fleet has never
   * adopted still travel the dev-server switch logic, where an unidentified server means
   * refuse, never stop. Fleet-native rows are covered by the structural pin above. */
  resetStubLog()
  const { ctx, app } = appWithTelemetry((c) => {
    c.telemetry.serverRunning = true
    c.telemetry.authRequired = false
    c.telemetry.apiReady = false
    c.telemetry.serverTarget = ""
    c.telemetry.loadedModelId = ""
    c.telemetry.fleet = null
  })
  const scratch = ctx.models.presets.find((p) => p.id === "lfm3-coder-iq8r")
  assert.ok(scratch && !scratch.inFleet, "fixture must carry the non-fleet lfm3-coder row")
  ctx.models.selectedId = scratch!.id
  app.settle()
  app.press("s")
  app.settle()
  const text = app.screen().join("\n")
  assert.ok(text.includes("Refusing to stop an unidentified server"), `expected refusal, got:\n${text}`)
  assert.ok(text.includes("API is not answering"), `the no-auth variant must explain itself differently, got:\n${text}`)
  assert.equal(readStubLog().includes("stop"), false, "no stop may reach the control plane")
})

test("blind-stop guard: server identified only by its API answer (loadedModelId) remains switchable", async () => {
  /* scratch rows — artifacts the fleet has never adopted — keep the dev-server switch:
   * stopping an identified scratch server to try another artifact is workshop scratching,
   * not fleet control. The row choice is the pin: lfm3-coder is never in the fleet fixture. */
  resetStubLog()
  const { ctx, app } = appWithTelemetry((c) => {
    c.telemetry.serverRunning = true
    c.telemetry.authRequired = true
    c.telemetry.apiReady = true
    c.telemetry.serverTarget = ""
    c.telemetry.loadedModelId = "some-resident-model"
    c.telemetry.fleet = null
  })
  const scratch = ctx.models.presets.find((p) => p.id === "lfm3-coder-iq8r")
  assert.ok(scratch && !scratch.inFleet, "fixture must carry the non-fleet lfm3-coder row")
  ctx.models.selectedId = scratch!.id
  app.settle()
  app.press("s")
  for (let i = 0; i < 30 && !readStubLog().includes("stop"); i++) {
    await new Promise((r) => setTimeout(r, 100))
    app.settle()
  }
  assert.ok(
    readStubLog().includes("stop"),
    `a server identified through its working API must remain switchable for scratch rows, stub: ${readStubLog()}`,
  )
})

test("blind-stop guard: fleet-visible telemetry never enters the single-model switch path", async () => {
  resetStubLog()
  const { ctx, app } = appWithTelemetry((c) => {
    c.telemetry.serverRunning = true
    c.telemetry.apiReady = true
    c.telemetry.serverTarget = ""
    c.telemetry.loadedModelId = ""
    c.telemetry.fleet = {
      models: [{ id: "qwen3.8-27b-iq3r-s-v4", state: "cold", aliases: ["qwen38"], inFlight: 0 } as never],
    } as never
  })
  /* the model IS in the fleet and cold — the amended one-plane law (operator reversal
   * 2026-12-20): activation fires the exact one-shot choose POST the dashboard and CLI
   * fire — never the scratch-server machinery, never the script control plane. */
  const posts: string[] = []
  const realFetch = globalThis.fetch
  globalThis.fetch = (async (input: unknown, init?: { method?: string }) => {
    const url = String((input as { url?: string })?.url ?? input)
    if ((init?.method ?? "GET") !== "GET") posts.push(`${init?.method} ${url}`)
    return new Response(JSON.stringify({ id: "qwen3.8-27b-iq3r-s-v4", state: "loading" }), { status: 200 })
  }) as never
  try {
    selectAndStart(ctx, app)
    for (let i = 0; i < 20 && posts.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 100))
      app.settle()
    }
  } finally {
    globalThis.fetch = realFetch
  }
  assert.ok(
    posts.some((p) => p.startsWith("POST http://127.0.0.1:") && p.endsWith("/admin/models/qwen3.8-27b-iq3r-s-v4/choose")),
    `cold fleet-row activation must fire the one-shot choose POST, got: ${JSON.stringify(posts)}`,
  )
  const shown = app.screen().join("\n")
  assert.ok(
    !shown.includes("Copied:"),
    `the copy-runaround is dead — nothing may be copied on activation, got:\n${shown}`,
  )
  assert.equal(
    readStubLog(),
    "",
    `fleet-mode activation must never touch the control plane, stub: ${readStubLog()}`,
  )
})

test("initial selection lands on the resident model, not the first row", async () => {
  const ctx = createAppContext()
  ctx.telemetry.apiReady = true
  ctx.telemetry.serverTarget = "fleet"
  ctx.telemetry.fleet = {
    version: "2.10.1",
    uptimeS: 42,
    models: [
      /* qwen38 is the FIRST preset in the fixture library order — the pre-fix initial
       * selection (listItems[0]) lands on it. It is cold here, so it must NOT be chosen. */
      { id: "qwen3.8-27b-iq3r-s-v4", state: "cold", inFlight: 0, waiting: 0, aliases: ["qwen38"], placement: "vram" },
      /* resident but NOT first in preset order — only the live-first rule finds it */
      { id: "gemma4-e4b-w4a8", state: "resident", inFlight: 0, waiting: 0, aliases: ["gemma4"], placement: "vram" },
    ],
  }
  const app = createTestApp({
    columns: 100,
    rows: 30,
    ...createRadTuiApp(ctx, { headless: true }),
  })
  app.settle()
  app.settle()
  const gemmaPreset = ctx.models.presets.find((p) => p.id === "gemma4-e4b-w4a8")
  assert.ok(gemmaPreset, "gemma4 preset must exist in the fixture library")
  assert.equal(
    ctx.models.selectedId,
    gemmaPreset.id,
    `initial selection must prefer the resident model over the first row, got ${ctx.models.selectedId}`,
  )
})

test("typeahead never hijacks registry letters: s on a list containing an s-row fires start, no selection jump", () => {
  /* 2026-12-17: the framework Listbox typeahead consumed char keys matching row names —
   * with StartLux in the library, pressing s jumped the selection to it and the start
   * action NEVER fired. Single letters belong to the action registry; search is the / filter. */
  resetStubLog()
  const { ctx, app } = appWithTelemetry((c) => {
    c.telemetry.serverRunning = true
    c.telemetry.authRequired = true
    c.telemetry.apiReady = false
    c.telemetry.serverTarget = ""
    c.telemetry.loadedModelId = ""
    c.telemetry.fleet = null
  })
  const hasSRow = ctx.models.presets.some((p) => p.id.startsWith("s") || p.friendlyName.toLowerCase().startsWith("s"))
  assert.ok(hasSRow, "the library fixture must contain a row starting with s for this regression to mean anything")

  const before = ctx.models.selectedId
  selectAndStart(ctx, app)  // presses s with qwen38 (or presets[0]) selected
  assert.equal(
    ctx.models.selectedId.startsWith("s") && before !== ctx.models.selectedId ? "jumped" : "stayed",
    "stayed",
    `typeahead must not move the selection to an s-row (jumped to ${ctx.models.selectedId})`,
  )
  const text = app.screen().join("\n")
  assert.ok(
    text.includes("API key is missing or unauthorized"),
    `the s action must reach startModelById — the key-blind teaching proves it fired, got:\n${text}`,
  )
})

test("AU-003: a running server with broken auth names the real problem instead of offering dead actions", () => {
  const { ctx, app } = appWithTelemetry((c) => {
    c.telemetry.serverRunning = true
    c.telemetry.authRequired = true
    c.telemetry.apiReady = false
    c.telemetry.serverTarget = ""
    c.telemetry.loadedModelId = ""
    c.telemetry.fleet = null
  })
  ctx.models.selectedId = ctx.models.presets[0]!.id
  app.settle()
  const text = app.screen().join("\n")
  assert.ok(text.includes("API key auth fails"), `the auth-broken hint must render, got:\n${text}`)
  assert.ok(!text.includes("Switch To This Model"), "dead switch actions must not be offered")
})

test("AU-003 negative control: passive mode never claims the API is broken", () => {
  const { ctx, app } = appWithTelemetry((c) => {
    c.userConfig.telemetryMode = "passive"
    c.telemetry.serverRunning = true
    c.telemetry.authRequired = false
    c.telemetry.apiReady = false
    c.telemetry.serverTarget = "qwen38"
    c.telemetry.loadedModelId = ""
    c.telemetry.fleet = null
  })
  ctx.models.selectedId = ctx.models.presets[0]!.id
  app.settle()
  const text = app.screen().join("\n")
  assert.ok(!text.includes("API does not answer") && !text.includes("API key auth fails"),
    `passive mode must not false-positive the broken-API banner, got:\n${text}`)
})
