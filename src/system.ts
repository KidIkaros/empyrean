import { type ChildProcess, execFile, spawn } from "node:child_process"
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { createConnection } from "node:net"
import { basename, dirname, join } from "node:path"
import { promisify } from "node:util"
import { type BindMode, discoverModelRoots, PATHS, type RadTuiUserConfig, type VallumSettings } from "./config.ts"
import { checkHfCli } from "./hf.ts"

const execFileAsync = promisify(execFile)

export interface ActiveRequestInfo {
  id: number
  state: string
  prompt: number
  output: number
  max: number
  ageS: number
  ttftS: number
  tps: number
}

export interface LiveRadianceStats {
  uptimeS: number
  startupS: number
  inFlight: number
  running: number
  waiting: number
  kvUtil: number
  kvTokensUsed: number
  kvTokensTotal: number
  kvTokensCached: number
  prefixHitRate: number
  linearHitRate: number
  prefillTps: number
  decodeTps: number
  draftAccept: number
  totalRequests: number
  ckptEvictionsStoreFull: number
  hitCutTokens: number
  requests: ActiveRequestInfo[]
  stallAlert: string
}

export interface FleetModelInfo {
  id: string
  state: string
  inFlight: number
  waiting: number
  aliases: string[]
  placement: string
  loadPhase?: string
}

export interface FleetSnapshot {
  version: string
  uptimeS: number
  models: FleetModelInfo[]
}

export interface TelemetrySnapshot {
  timestamp: number
  vramUsedBytes: number
  vramTotalBytes: number
  vramRatio: number
  serverRunning: boolean
  serverPid: number | null
  serverTarget: string
  serverHost: string
  serverPort: number
  healthOk: boolean
  authRequired: boolean
  apiReady: boolean
  loadedModelId: string
  loadedMaxCtx: number
  loadSeconds: number | null
  liveStats: LiveRadianceStats | null
  fleet: FleetSnapshot | null
  portlessUrl: string
  tailscaleOnline: boolean
  tailscaleIp: string
  tailscaleHost: string
  tailscaleDnsName: string
  tailscaleHttpsUrl: string
  tailscalePeers: Array<{ name: string; ip: string; online: boolean; os: string }>
  lanIp: string
  vallumAvailable: boolean
}

export interface PresetItem {
  id: string
  friendlyName: string
  label: string
  badge: string
  tagline: string
  vramNote: string
  sourceType: "preset" | "rad"
  yamlPath?: string
  radPath: string
  modelId: string
  sizeGiB: number | null
  ctx: number
  kv: string
  placement: string
  summary: string
  benchScore?: string
  benchDecode?: string
  benchColdTtft?: string
  fleetId?: string
  fleetAliases?: string[]
  inFleet?: boolean
  driveLabel?: string
}

export interface ConvertSource {
  id: string
  name: string
  kind: "hf" | "gguf"
  path: string
  sizeBytes: number
  modelType: string
  suggestedRecipe: string
  compatNote: string
}

export interface RecipeItem {
  name: string
  path: string
  summary: string
}

export interface BenchContender {
  label: string
  engine: string
  model: string
  score: string
  coldTtft: string
  decodeRange: string
  loadS: string
  quirks: string
}

export function formatGiB(bytes: number): string {
  return `${(bytes / 1024 ** 3).toFixed(2)} GiB`
}

function readGpuVramFromSysfs(): { used: number; total: number } | null {
  try {
    const drmDir = "/sys/class/drm"
    if (!existsSync(drmDir)) return null
    for (const entry of readdirSync(drmDir)) {
      if (!/^card\d+$/.test(entry)) continue
      const devDir = join(drmDir, entry, "device")
      const totalPath = join(devDir, "mem_info_vram_total")
      const usedPath = join(devDir, "mem_info_vram_used")
      if (!existsSync(totalPath) || !existsSync(usedPath)) continue
      const total = Number(readFileSync(totalPath, "utf8").trim())
      const used = Number(readFileSync(usedPath, "utf8").trim())
      if (Number.isFinite(total) && total > 2 * 1024 ** 3 && Number.isFinite(used)) {
        return { used, total }
      }
    }
  } catch {
    // fallback below
  }
  return null
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

function parseMetaFile(): { host: string; port: number; target: string } {
  const res = { host: "127.0.0.1", port: 8098, target: "" }
  try {
    if (!existsSync(PATHS.metaFile)) return res
    const lines = readFileSync(PATHS.metaFile, "utf8").split("\n")
    for (const line of lines) {
      const m = line.match(/^([a-zA-Z_]+)=(.*)$/)
      if (!m) continue
      const key = m[1]
      const val = m[2]!.replace(/^['"]|['"]$/g, "")
      if (key === "host" && val) res.host = val
      if (key === "port" && Number(val) > 0) res.port = Number(val)
      if (key === "target" && val) res.target = val
    }
  } catch {
    // ignore parse failure
  }
  return res
}

export function parseRadianceStats(raw: unknown): LiveRadianceStats | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  const num = (k: string): number => {
    const v = r[k]
    return typeof v === "number" && Number.isFinite(v) ? v : 0
  }
  if (typeof r.uptime_s !== "number" && typeof r.decode_tps !== "number" && typeof r.kv_tokens_total !== "number") {
    return null
  }
  const ckptEvictObj =
    r.ckpt_evictions && typeof r.ckpt_evictions === "object" && !Array.isArray(r.ckpt_evictions)
      ? (r.ckpt_evictions as Record<string, unknown>)
      : null
  const ckptEvictionsStoreFull =
    typeof ckptEvictObj?.store_full === "number" && Number.isFinite(ckptEvictObj.store_full)
      ? ckptEvictObj.store_full
      : 0

  const requests: ActiveRequestInfo[] = Array.isArray(r.requests)
    ? r.requests
        .filter((x): x is Record<string, unknown> => Boolean(x && typeof x === "object" && !Array.isArray(x)))
        .map((x) => ({
          id: typeof x.id === "number" ? x.id : 0,
          state: typeof x.state === "string" ? x.state : "unknown",
          prompt: typeof x.prompt === "number" ? x.prompt : 0,
          output: typeof x.output === "number" ? x.output : 0,
          max: typeof x.max === "number" ? x.max : 0,
          ageS: typeof x.age_s === "number" ? x.age_s : 0,
          ttftS: typeof x.ttft_s === "number" ? x.ttft_s : 0,
          tps: typeof x.tps === "number" ? x.tps : 0,
        }))
    : []

  const waitingReq = requests.find((q) => q.state === "waiting" && q.ageS >= 20)
  const longDecodeReq = requests.find((q) => q.state === "decode" && (q.output >= 4000 || q.ageS >= 120))
  const stallAlert = waitingReq
    ? `Queue blocked: req #${waitingReq.id} waiting ${Math.round(waitingReq.ageS)}s behind active req`
    : longDecodeReq
      ? `Long generation: req #${longDecodeReq.id} at ${longDecodeReq.output} tok (${Math.round(longDecodeReq.ageS)}s @ ${longDecodeReq.tps.toFixed(1)} tok/s)`
      : ""

  return {
    uptimeS: num("uptime_s"),
    startupS: num("startup_s"),
    inFlight: num("in_flight"),
    running: num("running"),
    waiting: num("waiting"),
    kvUtil: num("kv_util"),
    kvTokensUsed: num("kv_tokens_used"),
    kvTokensTotal: num("kv_tokens_total"),
    kvTokensCached: num("kv_tokens_cached"),
    prefixHitRate: num("prefix_hit_rate"),
    linearHitRate: num("linear_hit_rate"),
    prefillTps: num("prefill_tps"),
    decodeTps: num("decode_tps"),
    draftAccept: num("draft_accept"),
    totalRequests: num("total_requests"),
    ckptEvictionsStoreFull,
    hitCutTokens: num("hit_cut_tokens"),
    requests,
    stallAlert,
  }
}

export function parseFleetStatus(raw: unknown): FleetSnapshot | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  if (!Array.isArray(r.models)) return null
  const models: FleetModelInfo[] = []
  for (const item of r.models) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue
    const m = item as Record<string, unknown>
    if (m.adapter === true) continue
    const id = typeof m.id === "string" ? m.id : ""
    if (!id) continue
    const lp =
      m.load_progress && typeof m.load_progress === "object" && !Array.isArray(m.load_progress)
        ? (m.load_progress as Record<string, unknown>)
        : null
    models.push({
      id,
      state: typeof m.state === "string" ? m.state : "unknown",
      inFlight: typeof m.in_flight === "number" ? m.in_flight : 0,
      waiting: typeof m.waiting === "number" ? m.waiting : 0,
      aliases: Array.isArray(m.aliases) ? m.aliases.filter((a): a is string => typeof a === "string") : [],
      placement: typeof m.placement === "string" ? m.placement : "",
      loadPhase: typeof lp?.phase === "string" ? lp.phase : undefined,
    })
  }
  return {
    version: typeof r.version === "string" ? r.version : "",
    uptimeS: typeof r.uptime_s === "number" ? r.uptime_s : 0,
    models,
  }
}

export function parseTailscaleServeHttpsUrl(rawJson: string, localPort: number): string {
  try {
    const parsed = JSON.parse(rawJson) as {
      Web?: Record<string, { Handlers?: Record<string, { Proxy?: string }> }>
    }
    if (!parsed.Web || typeof parsed.Web !== "object") return ""
    const expected = new Set([
      `http://127.0.0.1:${localPort}`,
      `http://localhost:${localPort}`,
    ])
    for (const [hostPort, cfg] of Object.entries(parsed.Web)) {
      const proxyRaw = cfg?.Handlers?.["/"]?.Proxy ?? ""
      const proxy = proxyRaw.replace(/\/$/, "")
      if (!expected.has(proxy)) continue
      const idx = hostPort.lastIndexOf(":")
      if (idx <= 0) continue
      const host = hostPort.slice(0, idx)
      const port = hostPort.slice(idx + 1)
      return port === "443" ? `https://${host}` : `https://${host}:${port}`
    }
    return ""
  } catch {
    return ""
  }
}

export async function probePortlessUrl(name = "radiance"): Promise<string> {
  if (!existsSync(PATHS.portlessBin)) return ""
  try {
    const safeName = name.trim() || "radiance"
    const { stdout } = await execFileAsync(PATHS.portlessBin, ["list"], { timeout: 500 })
    if (!stdout.includes(`${safeName}.localhost`)) return ""
    const { stdout: getOut } = await execFileAsync(
      PATHS.portlessBin,
      ["get", safeName, "--no-worktree", "--json"],
      { timeout: 500 },
    )
    const parsed = JSON.parse(getOut) as { url?: string }
    return typeof parsed.url === "string" ? parsed.url : `http://${safeName}.localhost:1355`
  } catch {
    return ""
  }
}

export function getLocalProbeHost(serverHost: string, fallback = "127.0.0.1"): string {
  if (!serverHost || serverHost === "0.0.0.0" || serverHost === "::") return fallback
  return serverHost
}

export async function pollTelemetry(
  fallbackPort: number,
  apiKey = "",
  vallumBin = "vallum-demo",
  portlessName = "radiance",
): Promise<TelemetrySnapshot> {
  const sysfsVram = readGpuVramFromSysfs()
  const vramUsedBytes = sysfsVram?.used ?? 0
  const vramTotalBytes = sysfsVram?.total ?? 17095983104
  const vramRatio = vramTotalBytes > 0 ? Math.min(1, Math.max(0, vramUsedBytes / vramTotalBytes)) : 0

  let serverPid: number | null = null
  let serverRunning = false
  try {
    if (existsSync(PATHS.pidFile)) {
      const raw = Number(readFileSync(PATHS.pidFile, "utf8").trim())
      if (isPidAlive(raw)) {
        serverPid = raw
        serverRunning = true
      }
    }
  } catch {
    // ignore
  }

  const meta = parseMetaFile()
  const serverHost = serverRunning ? meta.host : "127.0.0.1"
  const serverPort = serverRunning ? meta.port : fallbackPort
  const serverTarget = serverRunning ? meta.target : ""

  let healthOk = false
  let authRequired = false
  let apiReady = false
  let loadedModelId = ""
  let loadedMaxCtx = 0
  let loadSeconds: number | null = null
  let liveStats: LiveRadianceStats | null = null
  let fleet: FleetSnapshot | null = null

  const probeHost = getLocalProbeHost(serverHost)
  const headers: Record<string, string> = {}
  const effectiveKey = apiKey || process.env.RADIANCE_API_KEY || ""
  if (effectiveKey) headers.Authorization = `Bearer ${effectiveKey}`

  try {
    const ctrlH = new AbortController()
    const timerH = setTimeout(() => ctrlH.abort(), 700)
    try {
      const hResp = await fetch(`http://${probeHost}:${serverPort}/health`, { signal: ctrlH.signal })
      healthOk = hResp.ok
    } finally {
      clearTimeout(timerH)
    }
  } catch {
    // offline
  }

  try {
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), 800)
    try {
      const resp = await fetch(`http://${probeHost}:${serverPort}/v1/models`, {
        signal: ctrl.signal,
        headers,
      })
      if (resp.status === 401 || resp.status === 403) {
        authRequired = true
      } else if (resp.ok) {
        const json = (await resp.json()) as {
          data?: Array<{ id?: string; max_model_len?: number; load_seconds?: number }>
        }
        const first = json.data?.[0]
        if (first?.id) {
          apiReady = true
          loadedModelId = first.id
          loadedMaxCtx = first.max_model_len ?? 0
          loadSeconds = typeof first.load_seconds === "number" ? first.load_seconds : null
        }
      }
    } finally {
      clearTimeout(timer)
    }
  } catch {
    // endpoint offline or loading
  }

  if (apiReady || healthOk) {
    try {
      const ctrlF = new AbortController()
      const timerF = setTimeout(() => ctrlF.abort(), 700)
      try {
        const fResp = await fetch(`http://${probeHost}:${serverPort}/admin/fleet`, {
          signal: ctrlF.signal,
          headers,
        })
        if (fResp.ok) {
          fleet = parseFleetStatus(await fResp.json())
        }
      } finally {
        clearTimeout(timerF)
      }
    } catch {
      // single-model or unavailable
    }

    const openFleetModel = fleet?.models.find((m) => {
      const s = m.state.toLowerCase()
      return s === "resident" || s === "open"
    })
    if (fleet) {
      loadedModelId = openFleetModel?.id ?? ""
    }
    if (!fleet || openFleetModel) {
      const statsPath = openFleetModel
        ? `/stats?model=${encodeURIComponent(openFleetModel.id)}`
        : "/stats"
      try {
        const ctrlS = new AbortController()
        const timerS = setTimeout(() => ctrlS.abort(), 700)
        try {
          const sResp = await fetch(`http://${probeHost}:${serverPort}${statsPath}`, {
            signal: ctrlS.signal,
            headers,
          })
          if (sResp.ok) {
            liveStats = parseRadianceStats(await sResp.json())
          }
        } finally {
          clearTimeout(timerS)
        }
      } catch {
        // stats unavailable
      }
    }
  }

  const [portlessUrl, tailscaleInfo, tailscaleHttpsUrl, lanIp, vallumAvailable] = await Promise.all([
    probePortlessUrl(portlessName),
    (async () => {
      let tailscaleOnline = false
      let tailscaleIp = ""
      let tailscaleHost = ""
      let tailscaleDnsName = ""
      const tailscalePeers: TelemetrySnapshot["tailscalePeers"] = []
      try {
        const { stdout } = await execFileAsync("tailscale", ["status", "--json"], { timeout: 1500 })
        const ts = JSON.parse(stdout) as {
          BackendState?: string
          Self?: { HostName?: string; DNSName?: string; TailscaleIPs?: string[]; Online?: boolean }
          Peer?: Record<string, { HostName?: string; TailscaleIPs?: string[]; Online?: boolean; OS?: string }>
        }
        tailscaleIp = ts.Self?.TailscaleIPs?.[0] ?? ""
        tailscaleHost = ts.Self?.HostName ?? ""
        tailscaleDnsName = (ts.Self?.DNSName ?? "").replace(/\.$/, "")
        tailscaleOnline = ts.BackendState === "Running" && Boolean(tailscaleIp)
        if (ts.Peer) {
          for (const p of Object.values(ts.Peer)) {
            tailscalePeers.push({
              name: p.HostName ?? "peer",
              ip: p.TailscaleIPs?.[0] ?? "",
              online: Boolean(p.Online),
              os: p.OS ?? "",
            })
          }
          tailscalePeers.sort((a, b) => Number(b.online) - Number(a.online) || a.name.localeCompare(b.name))
        }
      } catch {
        // tailscale missing or stopped
      }
      return { tailscaleOnline, tailscaleIp, tailscaleHost, tailscaleDnsName, tailscalePeers }
    })(),
    (async () => {
      try {
        const { stdout } = await execFileAsync("tailscale", ["serve", "status", "--json"], { timeout: 1000 })
        return parseTailscaleServeHttpsUrl(stdout, serverPort)
      } catch {
        return ""
      }
    })(),
    (async () => {
      try {
        const { stdout } = await execFileAsync("hostname", ["-I"], { timeout: 800 })
        const firstIp = stdout
          .trim()
          .split(/\s+/)
          .find((ip) => ip.includes(".") && !ip.startsWith("100."))
        return firstIp || "127.0.0.1"
      } catch {
        return "127.0.0.1"
      }
    })(),
    (async () => {
      try {
        await execFileAsync("which", [vallumBin || "vallum-demo"], { timeout: 500 })
        return true
      } catch {
        return existsSync(vallumBin)
      }
    })(),
  ])

  return {
    timestamp: Date.now(),
    vramUsedBytes,
    vramTotalBytes,
    vramRatio,
    serverRunning,
    serverPid,
    serverTarget,
    serverHost,
    serverPort,
    healthOk,
    authRequired,
    apiReady,
    loadedModelId,
    loadedMaxCtx,
    loadSeconds,
    liveStats,
    fleet,
    portlessUrl,
    tailscaleOnline: tailscaleInfo.tailscaleOnline,
    tailscaleIp: tailscaleInfo.tailscaleIp,
    tailscaleHost: tailscaleInfo.tailscaleHost,
    tailscaleDnsName: tailscaleInfo.tailscaleDnsName,
    tailscaleHttpsUrl,
    tailscalePeers: tailscaleInfo.tailscalePeers,
    lanIp,
    vallumAvailable,
  }
}

function parseSimplePresetYaml(path: string): {
  modelId: string
  radPath: string
  ctx: number
  kv: string
  placement: string
} {
  const text = readFileSync(path, "utf8")
  const modelIdMatch = text.match(/models:\s*\n\s+([^\s:]+):/)
  const radMatch = text.match(/^\s*model:\s*(.+)/m)
  const ctxMatch = text.match(/^\s*max-model-len:\s*(\d+)/m)
  const kvMatch = text.match(/^\s*kv-cache-dtype:\s*(\S+)/m)
  const placeMatch = text.match(/^\s*placement:\s*(\S+)/m)
  const rawRad = radMatch?.[1]?.trim() ?? ""
  const resolvedRad = rawRad
    .replace(/\$\{RADIANCE_RAD_DIR\}/g, PATHS.defaultRadOutDir)
    .replace(/\$\{RADIANCE_DEPLOY_DIR\}/g, PATHS.deployDir)
  return {
    modelId: modelIdMatch?.[1]?.trim() ?? basename(path, ".yaml"),
    radPath: resolvedRad,
    ctx: Number(ctxMatch?.[1] ?? 65536),
    kv: kvMatch?.[1]?.trim() ?? "i8",
    placement: placeMatch?.[1]?.trim() ?? "all_vram",
  }
}

export function loadBenchScorecard(): BenchContender[] {
  try {
    if (!existsSync(PATHS.benchSummary)) return []
    const json = JSON.parse(readFileSync(PATHS.benchSummary, "utf8")) as {
      contenders?: Array<Record<string, unknown>>
    }
    return (json.contenders ?? []).map((c) => {
      const dec = Array.isArray(c.decode_tok_s_observed)
        ? (c.decode_tok_s_observed as number[])
        : []
      const minD = dec.length > 0 ? Math.min(...dec).toFixed(1) : "—"
      const maxD = dec.length > 0 ? Math.max(...dec).toFixed(1) : "—"
      const decodeRange = dec.length > 0 ? (minD === maxD ? `${maxD} tok/s` : `${minD}-${maxD} tok/s`) : "—"
      const cold =
        typeof c.cold_29k_prefill_ttft_s === "number"
          ? `${c.cold_29k_prefill_ttft_s}s`
          : typeof c.cold_29k_prefill_s === "number"
            ? `${c.cold_29k_prefill_s}s`
            : "—"
      return {
        label: String(c.label ?? ""),
        engine: String(c.engine ?? ""),
        model: String(c.model ?? ""),
        score: String(c.score ?? "—"),
        coldTtft: cold,
        decodeRange,
        loadS: typeof c.load_s === "number" ? `${c.load_s}s` : "—",
        quirks: String(c.quirks ?? ""),
      }
    })
  } catch {
    return []
  }
}

export function describeDriveLabel(fullPath: string): string {
  if (fullPath.startsWith("/mnt/")) {
    const seg = fullPath.slice(5).split("/")[0] ?? "mnt"
    return seg.length > 18 ? `${seg.slice(0, 15)}...` : seg
  }
  const mediaMatch = fullPath.match(/^\/media\/[^/]+\/([^/]+)/)
  if (mediaMatch?.[1]) return mediaMatch[1]
  return "local"
}

export function scanLocalRadFiles(extraRoots: string[] = [], maxDepth = 3): string[] {
  const roots = Array.from(
    new Set([
      PATHS.defaultRadOutDir,
      PATHS.benchDir,
      ...discoverModelRoots(),
      ...discoverModelRoots().map((r) => dirname(r)),
      ...extraRoots,
    ].filter((r) => Boolean(r) && existsSync(r))),
  )
  const skipDirs = new Set([
    "node_modules",
    ".git",
    ".cache",
    "build",
    "dist",
    "lost+found",
    "__pycache__",
    "target",
    "$RECYCLE.BIN",
    "System Volume Information",
  ])
  const found = new Set<string>()
  const visitedDirs = new Set<string>()

  const walk = (dir: string, depth: number) => {
    if (depth > maxDepth || visitedDirs.has(dir)) return
    visitedDirs.add(dir)
    try {
      const entries = readdirSync(dir, { withFileTypes: true })
      for (const ent of entries) {
        if (ent.name.startsWith(".") || skipDirs.has(ent.name)) continue
        const full = join(dir, ent.name)
        if (ent.isFile() && ent.name.endsWith(".rad")) {
          found.add(full)
        } else if (ent.isDirectory() && depth < maxDepth) {
          walk(full, depth + 1)
        }
      }
    } catch {
      // ignore unreadable mount or permission error
    }
  }

  for (const r of roots) {
    walk(r, 0)
  }
  return Array.from(found).sort()
}

export interface FleetYamlEntry {
  id: string
  radPath: string
  aliases: string[]
  ctx: number
  kv: string
  placement: string
}

export function parseFleetYamlModels(fleetYamlPath: string): FleetYamlEntry[] {
  try {
    if (!existsSync(fleetYamlPath)) return []
    const raw = readFileSync(fleetYamlPath, "utf8")
    const entries: FleetYamlEntry[] = []
    let inModels = false
    let cur: FleetYamlEntry | null = null

    for (const rawLine of raw.split("\n")) {
      const line = rawLine.replace(/\r$/, "")
      if (line && !/^\s/.test(line)) {
        if (line.startsWith("models:")) {
          inModels = true
        } else {
          if (cur) entries.push(cur)
          cur = null
          inModels = false
        }
        continue
      }
      if (!inModels) continue
      const modelHdr = line.match(/^  ([a-zA-Z0-9._-]+):\s*$/)
      if (modelHdr?.[1]) {
        if (cur) entries.push(cur)
        cur = {
          id: modelHdr[1],
          radPath: "",
          aliases: [],
          ctx: 65536,
          kv: "i8",
          placement: "auto",
        }
        continue
      }
      if (!cur) continue
      const trimmed = line.trim()
      if (trimmed.startsWith("model:")) {
        cur.radPath = trimmed
          .slice(6)
          .trim()
          .replace(/\$\{RADIANCE_RAD_DIR\}/g, PATHS.defaultRadOutDir)
          .replace(/\$\{RADIANCE_DEPLOY_DIR\}/g, PATHS.deployDir)
      } else if (trimmed.startsWith("aliases:")) {
        const inner = trimmed.slice(8).trim().replace(/^\[|\]$/g, "")
        cur.aliases = inner
          .split(",")
          .map((s) => s.trim().replace(/^['"]|['"]$/g, ""))
          .filter(Boolean)
      } else if (trimmed.startsWith("max-model-len:")) {
        const n = Number(trimmed.slice(14).trim())
        if (Number.isFinite(n) && n > 0) cur.ctx = n
      } else if (trimmed.startsWith("kv-cache-dtype:")) {
        cur.kv = trimmed.slice(15).trim() || cur.kv
      } else if (trimmed.startsWith("placement:")) {
        cur.placement = trimmed.slice(10).trim() || cur.placement
      }
    }
    if (cur) entries.push(cur)
    return entries
  } catch {
    return []
  }
}

export function discoverPresets(): PresetItem[] {
  const scorecard = loadBenchScorecard()
  const byLabel = new Map(scorecard.map((s) => [s.label, s]))
  const fleetEntries = parseFleetYamlModels(PATHS.fleetYaml)
  const fleetByPath = new Map(fleetEntries.map((e) => [e.radPath, e]))
  const fleetByBase = new Map(fleetEntries.filter((e) => e.radPath).map((e) => [basename(e.radPath), e]))
  const presets: PresetItem[] = []

  const known: Array<{
    id: string
    friendlyName: string
    yaml: string
    badge: string
    tagline: string
    vramNote: string
    benchKey: string
    summary: string
  }> = [
    {
      id: "fleet",
      friendlyName: "Always-On Multi-Model Fleet",
      yaml: join(PATHS.deployDir, "fleet.yaml"),
      badge: "★ Paid-API Mode",
      tagline: "One server, on-demand model switching, idle VRAM unload, hot reload",
      vramNote: "0 GB idle · loads requested model automatically",
      benchKey: byLabel.has("radiance-qwen38-tuned") ? "radiance-qwen38-tuned" : "radiance-qwen38",
      summary: "Single persistent endpoint serving Qwen 3.8 27B, Gemma 4 E4B, and Qwen 4 35B on demand with TTL unload and hot reload.",
    },
    {
      id: "qwen38",
      friendlyName: "Qwen 3.8 27B",
      yaml: join(PATHS.deployDir, "qwen3.8-27b-highctx.yaml"),
      badge: "★ Best",
      tagline: "Best overall for Hermes & coding · Fits 100% on GPU",
      vramNote: "13.5 / 15.9 GB VRAM (100% on GPU)",
      benchKey: byLabel.has("radiance-qwen38-tuned") ? "radiance-qwen38-tuned" : "radiance-qwen38",
      summary: "Top choice for daily Hermes & coding work. Runs completely inside GPU memory at 64K context.",
    },
    {
      id: "gemma4",
      friendlyName: "Gemma 4 E4B",
      yaml: join(PATHS.deployDir, "gemma4-e4b-highctx.yaml"),
      badge: "⚡ Fast",
      tagline: "Fastest & lightest · Text + vision · Half your GPU",
      vramNote: "6.9 / 15.9 GB VRAM (100% on GPU)",
      benchKey: "radiance-gemma4",
      summary: "Starts fast and answers in ~5s on long prompts. Great lightweight multimodal runner.",
    },
    {
      id: "qwen4-df2",
      friendlyName: "Qwen 4 35B MoE (DFlash2)",
      yaml: join(PATHS.deployDir, "qwen4-35b-iq6r-df2-highctx.yaml"),
      badge: "Large MoE",
      tagline: "Large 35B sparse MoE · Uses GPU + system RAM",
      vramNote: "15.7 / 15.9 GB VRAM + 13.8 GB RAM",
      benchKey: "radiance-qwen4-iq6r-df2",
      summary: "High-parameter MoE with pinned hot experts and DFlash2 speculative decoding.",
    },
    {
      id: "qwen4",
      friendlyName: "Qwen 4 35B MoE (MTP)",
      yaml: join(PATHS.deployDir, "qwen4-35b-iq6r-highctx.yaml"),
      badge: "Large MoE",
      tagline: "Large 35B MoE with MTP drafter · Uses GPU + RAM",
      vramNote: "15.7 / 15.9 GB VRAM + 14.9 GB RAM",
      benchKey: "radiance-qwen4-iq6r",
      summary: "35B MoE using MTP prediction and disk-backed embeddings.",
    },
  ]

  const seenRadPaths = new Set<string>()
  for (const k of known) {
    if (!existsSync(k.yaml)) continue
    const parsed = parseSimplePresetYaml(k.yaml)
    if (k.id !== "fleet") {
      seenRadPaths.add(parsed.radPath)
    }
    let sizeGiB: number | null = null
    if (k.id !== "fleet") {
      try {
        if (parsed.radPath && existsSync(parsed.radPath)) {
          sizeGiB = statSync(parsed.radPath).size / 1024 ** 3
        }
      } catch {
        // unmounted or inaccessible
      }
    }
    const bench = k.benchKey ? byLabel.get(k.benchKey) : undefined
    const fleetMatch =
      k.id === "fleet"
        ? undefined
        : fleetByPath.get(parsed.radPath) ?? fleetByBase.get(basename(parsed.radPath))
    presets.push({
      id: k.id,
      friendlyName: k.friendlyName,
      label: `${k.friendlyName} (${k.badge})`,
      badge: k.badge,
      tagline: k.tagline,
      vramNote: k.vramNote,
      sourceType: "preset",
      yamlPath: k.yaml,
      radPath: k.id === "fleet" ? "" : parsed.radPath,
      modelId: k.id === "fleet" ? "default (fleet)" : parsed.modelId,
      sizeGiB,
      ctx: parsed.ctx,
      kv: k.id === "fleet" ? "i4r / i8" : parsed.kv,
      placement: k.id === "fleet" ? "on_demand" : parsed.placement,
      summary: k.summary,
      benchScore: bench?.score,
      benchDecode: bench?.decodeRange,
      benchColdTtft: bench?.coldTtft,
      fleetId: fleetMatch?.id,
      fleetAliases: fleetMatch?.aliases,
      inFleet: Boolean(fleetMatch),
      driveLabel: k.id === "fleet" ? "all drives" : describeDriveLabel(parsed.radPath),
    })
  }

  const scannedRadPaths = scanLocalRadFiles(
    fleetEntries.map((e) => dirname(e.radPath)).filter(Boolean),
    3,
  )
  for (const full of scannedRadPaths) {
    if (seenRadPaths.has(full)) continue
    seenRadPaths.add(full)
    try {
      const st = statSync(full)
      const name = basename(full, ".rad")
      const sizeGiB = st.size / 1024 ** 3
      const fleetMatch = fleetByPath.get(full) ?? fleetByBase.get(basename(full))
      const drive = describeDriveLabel(full)
      presets.push({
        id: full,
        friendlyName: name,
        label: name,
        badge: fleetMatch ? "In Fleet" : `Local (${drive})`,
        tagline: fleetMatch
          ? `Registered in Fleet (${sizeGiB.toFixed(1)} GB · ${drive})`
          : `Auto-discovered .rad (${sizeGiB.toFixed(1)} GB · ${drive})`,
        vramNote: `${sizeGiB.toFixed(1)} GB container · ${fleetMatch?.placement || "auto"}`,
        sourceType: "rad",
        radPath: full,
        modelId: fleetMatch?.id || name,
        sizeGiB,
        ctx: fleetMatch?.ctx ?? 65536,
        kv: fleetMatch?.kv ?? "i8",
        placement: fleetMatch?.placement ?? "auto",
        summary: `Serve ${name} from ${dirname(full)}`,
        fleetId: fleetMatch?.id,
        fleetAliases: fleetMatch?.aliases,
        inFleet: Boolean(fleetMatch),
        driveLabel: drive,
      })
    } catch {
      // ignore stat failure
    }
  }

  return presets
}

export function discoverRecipes(): RecipeItem[] {
  const out: RecipeItem[] = [{ name: "(pack-as-is)", path: "", summary: "No recipe (keep BF16/source weights as stored)" }]
  try {
    if (!existsSync(PATHS.recipesDir)) return out
    const files = readdirSync(PATHS.recipesDir)
      .filter((f) => f.endsWith(".recipe"))
      .sort()
    for (const f of files) {
      const full = join(PATHS.recipesDir, f)
      let summary = f
      try {
        const lines = readFileSync(full, "utf8")
          .split("\n")
          .map((l) => l.trim())
          .filter((l) => l.startsWith("#") && l.length > 2)
        if (lines[0]) summary = lines[0].replace(/^#\s*/, "").slice(0, 72)
      } catch {
        // ignore
      }
      out.push({ name: f, path: full, summary })
    }
  } catch {
    // ignore
  }
  return out
}

function suggestRecipeForName(name: string, kind: "hf" | "gguf", recipes: RecipeItem[]): { recipe: string; compatNote: string } {
  const low = name.toLowerCase()
  const has = (needle: string) => recipes.find((r) => r.name.toLowerCase().includes(needle))?.name ?? ""
  if (kind === "gguf") {
    if (low.includes("qwen4")) {
      return {
        recipe: "(pack-as-is)",
        compatNote: "Qwen4 GGUF can be repacked with rad-convert (--pack-as-is or qwen4exp-gguf recipe). Verify IQ/QK types with rad-info.",
      }
    }
    return {
      recipe: "(pack-as-is)",
      compatNote: "GGUF source: Radiance supports GGUF for Qwen4 / LFM / Hy3 / Bailing / DeepSeek; Qwen3.8 & Gemma4 recipes expect Hugging Face BF16 dirs.",
    }
  }
  if (low.includes("gemma-4-e4b") || low.includes("gemma4-e4b")) {
    return { recipe: has("gemma4-e4b-bf16-w4a8.recipe") || "(pack-as-is)", compatNote: "HF BF16 Gemma-4 E4B matches stock gemma4-e4b W4A8 recipe." }
  }
  if (low.includes("spark-x2.6") || low.includes("spark2")) {
    return { recipe: has("spark-x26-4b-iq8r.recipe") || "(pack-as-is)", compatNote: "HF Spark X2.6 matches spark-x26-4b-iq8r.recipe cleanly." }
  }
  if (low.includes("lfm3")) {
    return { recipe: has("lfm3-1.7b-iq8r.recipe") || "(pack-as-is)", compatNote: "HF LFM3-1.7B matches lfm3-1.7b-iq8r.recipe." }
  }
  if (low.includes("qwen4")) {
    return { recipe: has("qwen4-35b-a3b-iq6r-df2.recipe") || "(pack-as-is)", compatNote: "HF Qwen4-35B-A3B matches IQR / DFlash2 recipes." }
  }
  if (low.includes("qwen3.8") || low.includes("qwen35")) {
    return { recipe: has("q38-27b") || "(pack-as-is)", compatNote: "HF Qwen3.5/3.8 matches IQ8R / IQR-V4 recipes." }
  }
  return { recipe: "(pack-as-is)", compatNote: "HF Safetensors directory: choose a matching recipe or pack BF16 as-is." }
}

export function discoverConvertSources(recipes: RecipeItem[]): ConvertSource[] {
  const sources: ConvertSource[] = []
  const seen = new Set<string>()

  const inspectDir = (dir: string, depth: number) => {
    if (depth > 2 || !existsSync(dir)) return
    let entries: string[] = []
    try {
      entries = readdirSync(dir)
    } catch {
      return
    }
    const hasConfig = entries.includes("config.json")
    const hasSafetensors = entries.some((e) => e.endsWith(".safetensors") || e === "model.safetensors.index.json")
    if (hasConfig && hasSafetensors && !seen.has(dir)) {
      seen.add(dir)
      let modelType = "hf"
      try {
        const cfg = JSON.parse(readFileSync(join(dir, "config.json"), "utf8")) as { model_type?: string }
        if (cfg.model_type) modelType = cfg.model_type
      } catch {
        // ignore
      }
      let sizeBytes = 0
      for (const e of entries) {
        if (e.endsWith(".safetensors")) {
          try {
            sizeBytes += statSync(join(dir, e)).size
          } catch {
            // ignore
          }
        }
      }
      const name = basename(dir)
      const s = suggestRecipeForName(name, "hf", recipes)
      sources.push({
        id: dir,
        name,
        kind: "hf",
        path: dir,
        sizeBytes,
        modelType,
        suggestedRecipe: s.recipe,
        compatNote: s.compatNote,
      })
      return
    }

    for (const e of entries) {
      if (e.startsWith(".") || e === "radiance-rad") continue
      const full = join(dir, e)
      try {
        const st = statSync(full)
        if (st.isDirectory()) {
          inspectDir(full, depth + 1)
        } else if (e.endsWith(".gguf") && !e.startsWith("mmproj") && !seen.has(full)) {
          seen.add(full)
          const s = suggestRecipeForName(e, "gguf", recipes)
          sources.push({
            id: full,
            name: e,
            kind: "gguf",
            path: full,
            sizeBytes: st.size,
            modelType: "gguf",
            suggestedRecipe: s.recipe,
            compatNote: s.compatNote,
          })
        }
      } catch {
        // ignore unreadable entries
      }
    }
  }

  for (const root of discoverModelRoots()) {
    inspectDir(root, 0)
  }

  sources.sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === "hf" ? -1 : 1))
  return sources
}

export function filterMatchingRecipes(source: ConvertSource | undefined, allRecipes: RecipeItem[]): RecipeItem[] {
  if (!source) return allRecipes.slice(0, 8)
  const low = source.name.toLowerCase()
  const tokens: string[] = []
  if (low.includes("gemma-4-e4b") || low.includes("gemma4-e4b")) tokens.push("gemma4-e4b")
  else if (low.includes("gemma")) tokens.push("gemma")
  if (low.includes("qwen4")) tokens.push("qwen4")
  if (low.includes("qwen3.8") || low.includes("qwen3-8")) tokens.push("q38", "qwen3.8", "qwen35")
  if (low.includes("qwen3")) tokens.push("qwen3")
  if (low.includes("spark")) tokens.push("spark")
  if (low.includes("lfm3") || low.includes("lfm-3")) tokens.push("lfm3")
  if (low.includes("minicpm")) tokens.push("minicpm")
  if (low.includes("muse")) tokens.push("muse")
  if (low.includes("glm")) tokens.push("glm")
  if (low.includes("deepseek")) tokens.push("deepseek")
  if (low.includes("inkling")) tokens.push("inkling")
  if (low.startsWith("d1")) tokens.push("d1-")

  const packAsIs = allRecipes.find((r) => r.name === "(pack-as-is)")
  const suggested = allRecipes.find((r) => r.name === source.suggestedRecipe && r.name !== "(pack-as-is)")
  const matches = allRecipes.filter(
    (r) =>
      r.name !== "(pack-as-is)" &&
      r.name !== suggested?.name &&
      tokens.some((tok) => r.name.toLowerCase().includes(tok)),
  )
  const picked: RecipeItem[] = []
  if (suggested) picked.push(suggested)
  picked.push(...matches.slice(0, 8))
  if (packAsIs) picked.push(packAsIs)
  return picked.length > 0 ? picked : allRecipes.slice(0, 10)
}

export function resolveBindHost(mode: BindMode, telemetry: TelemetrySnapshot): string {
  if (mode === "tailnet") return telemetry.tailscaleIp || "0.0.0.0"
  if (mode === "lan") return "0.0.0.0"
  return "127.0.0.1"
}

export function startRadianceServer(
  target: string,
  cfg: RadTuiUserConfig,
  telemetry: TelemetrySnapshot,
  onOutput: (line: string) => void,
  onDone: (code: number) => void,
): ChildProcess {
  const host = resolveBindHost(cfg.bindMode, telemetry)
  const args = [PATHS.serveScript, "start", target, "--host", host, "--port", String(cfg.port)]
  if (cfg.ctxOverride && cfg.ctxOverride > 0) {
    args.push("--ctx", String(cfg.ctxOverride))
  }
  if (cfg.kvOverride) {
    args.push("--kv", cfg.kvOverride)
  }
  if (cfg.apiKey.trim()) {
    args.push("--api-key", cfg.apiKey.trim())
  }
  const child = spawn("bash", args, { stdio: ["ignore", "pipe", "pipe"] })
  const pump = (buf: Buffer) => {
    for (const l of buf.toString("utf8").split("\n")) {
      if (l.trim()) onOutput(l.trim())
    }
  }
  child.stdout?.on("data", pump)
  child.stderr?.on("data", pump)
  child.on("error", (err: Error) => {
    onOutput(`radiance server failed to start: ${err.message}`)
    onDone(1)
  })
  child.on("close", (code) => onDone(code ?? 1))
  return child
}

export function stopRadianceServer(
  force: boolean,
  onOutput: (line: string) => void,
  onDone: (code: number) => void,
): ChildProcess {
  const args = [PATHS.serveScript, "stop", ...(force ? ["--force"] : [])]
  const child = spawn("bash", args, { stdio: ["ignore", "pipe", "pipe"] })
  const pump = (buf: Buffer) => {
    for (const l of buf.toString("utf8").split("\n")) {
      if (l.trim()) onOutput(l.trim())
    }
  }
  child.stdout?.on("data", pump)
  child.stderr?.on("data", pump)
  child.on("error", (err: Error) => {
    onOutput(`radiance server stop failed: ${err.message}`)
    onDone(1)
  })
  child.on("close", (code) => onDone(code ?? 1))
  return child
}

export function buildConvertArgs(opts: {
  sourcePath: string
  outputPath: string
  recipePath: string
  maxCtx: number
}): string[] {
  const args = [opts.sourcePath, "-o", opts.outputPath, "--max-ctx", String(opts.maxCtx)]
  if (opts.recipePath) {
    args.push("--recipe", opts.recipePath)
  }
  return args
}

export function runRadConvert(
  opts: { sourcePath: string; outputPath: string; recipePath: string; maxCtx: number },
  onOutput: (line: string) => void,
  onDone: (code: number) => void,
): ChildProcess {
  const args = buildConvertArgs(opts)
  const child = spawn(PATHS.radConvertBin, args, {
    env: { ...process.env, RADIANCE_HOME: PATHS.radianceHome },
    stdio: ["ignore", "pipe", "pipe"],
  })
  const pump = (buf: Buffer) => {
    for (const l of buf.toString("utf8").split("\n")) {
      if (l.trim()) onOutput(l)
    }
  }
  child.stdout?.on("data", pump)
  child.stderr?.on("data", pump)
  child.on("error", (err: Error) => {
    onOutput(`rad-convert failed to start: ${err.message}`)
    onDone(1)
  })
  child.on("close", async (code) => {
    const rc = code ?? 1
    if (rc === 0 && existsSync(opts.outputPath)) {
      try {
        const { stdout } = await execFileAsync(PATHS.radInfoBin, [opts.outputPath], {
          env: { ...process.env, RADIANCE_HOME: PATHS.radianceHome },
          timeout: 15000,
        })
        onOutput("=== rad-info verification ===")
        for (const l of stdout.split("\n").slice(0, 18)) {
          if (l.trim()) onOutput(l)
        }
      } catch (err) {
        onOutput(`rad-info check warning: ${String(err)}`)
      }
    }
    onDone(rc)
  })
  return child
}

export function runRadAutotune(
  radPath: string,
  opts: {
    targetCtx?: number
    profile?: "agent" | "fast" | "max-ctx"
    fleetYaml?: string
    apply?: boolean
    tuneKernels?: boolean
  },
  onOutput: (line: string) => void,
  onDone: (res: { ok: boolean; code: number; applied: boolean }) => void,
): ChildProcess {
  const args = [radPath]
  if (opts.targetCtx && opts.targetCtx > 0) {
    args.push("--target-ctx", String(opts.targetCtx))
  }
  if (opts.profile) {
    args.push("--profile", opts.profile)
  }
  const fleetYaml = opts.fleetYaml || (opts.apply ? PATHS.fleetYaml : "")
  if (fleetYaml) {
    args.push("--fleet-yaml", fleetYaml)
  }
  if (opts.apply) {
    args.push("--apply")
  }
  if (opts.tuneKernels) {
    args.push("--tune-kernels")
  }

  const child = spawn(PATHS.radAutotuneBin, args, {
    env: { ...process.env, RADIANCE_HOME: PATHS.radianceHome },
    stdio: ["ignore", "pipe", "pipe"],
  })
  const pump = (buf: Buffer) => {
    for (const l of buf.toString("utf8").split("\n")) {
      if (l.trim()) onOutput(l)
    }
  }
  child.stdout?.on("data", pump)
  child.stderr?.on("data", pump)
  child.on("error", (err: Error) => {
    onOutput(`rad-autotune failed to start: ${err.message}`)
    onDone({ ok: false, code: 1, applied: false })
  })
  child.on("close", async (code) => {
    const rc = code ?? 1
    let applied = rc === 0 && Boolean(opts.apply)
    if (applied) {
      try {
        await execFileAsync("bash", [PATHS.serveScript, "reload"], { timeout: 15000 })
        onOutput("✔ Live Fleet reloaded with newly tuned model.")
      } catch {
        // Fleet not running or single-model mode; YAML update is still saved
      }
    }
    onDone({ ok: rc === 0, code: rc, applied })
  })
  return child
}

export function readLogTail(maxLines = 120): string[] {
  try {
    if (!existsSync(PATHS.radianceLog)) return ["(No server log yet at /tmp/rx9060xt-radiance.log)"]
    const lines = readFileSync(PATHS.radianceLog, "utf8").split("\n")
    return lines.slice(Math.max(0, lines.length - maxLines))
  } catch (err) {
    return [`Error reading log: ${String(err)}`]
  }
}

export function buildVallumBridgeCommand(vallum: VallumSettings, port: number, tailscaleIp: string): string {
  const bin = vallum.binPath || "vallum-demo"
  switch (vallum.mode) {
    case "tailnet-direct":
      return [
        `# Direct encrypted Tailnet endpoint (once peer joins your Tailscale net):`,
        `./scripts/rx9060xt-serve.sh start qwen38 --host ${tailscaleIp || "100.x.y.z"} --port ${port}`,
        `# Remote workstation Hermes:`,
        `hermes chat --provider custom --base-url http://${tailscaleIp || "100.x.y.z"}:${port}/v1 --api-key local -m qwen3.8-27b-iq3r-s-v4`,
      ].join("\n")
    case "vallum-offer":
      return `${bin} offer --rendezvous ${vallum.rendezvousAddr || "<server-ip:39199>"}${vallum.advertiseAddr ? ` --advertise ${vallum.advertiseAddr}` : ""}`
    case "vallum-join":
      return `${bin} join --rendezvous ${vallum.rendezvousAddr || "<server-ip:39199>"} --phrase ${vallum.phrase || "<num-word-word>"}`
    case "vallum-lan":
      return `${bin} offer --lan`
  }
}

export interface StreamChatCallbacks {
  onDelta: (textChunk: string) => void
  onDone: (stats: { ttftMs: number; totalMs: number; tokens: number; tokPerSec: number }) => void
  onError: (msg: string) => void
}

export async function streamChatCompletion(
  opts: {
    baseUrl: string
    apiKey: string
    model: string
    messages: Array<{ role: "system" | "user" | "assistant"; content: string }>
    reasoningEffort?: string
    signal?: AbortSignal
  },
  cb: StreamChatCallbacks,
): Promise<void> {
  const t0 = performance.now()
  let firstTokAt: number | null = null
  let chunkCount = 0
  let usageCompletionTokens = 0

  try {
    const headers: Record<string, string> = { "Content-Type": "application/json" }
    if (opts.apiKey) headers.Authorization = `Bearer ${opts.apiKey}`
    const body = {
      model: opts.model,
      messages: opts.messages,
      temperature: 0.2,
      stream: true,
      stream_options: { include_usage: true },
      ...(opts.reasoningEffort ? { reasoning_effort: opts.reasoningEffort } : {}),
    }
    const resp = await fetch(`${opts.baseUrl.replace(/\/$/, "")}/chat/completions`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: opts.signal,
    })
    if (!resp.ok || !resp.body) {
      const errText = await resp.text().catch(() => resp.statusText)
      cb.onError(`HTTP ${resp.status}: ${errText.slice(0, 220)}`)
      return
    }
    const reader = resp.body.getReader()
    const decoder = new TextDecoder()
    let buf = ""
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      buf += decoder.decode(value, { stream: true })
      let idx: number
      while ((idx = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, idx).trim()
        buf = buf.slice(idx + 1)
        if (!line.startsWith("data:")) continue
        const payload = line.slice(5).trim()
        if (payload === "[DONE]") continue
        try {
          const parsed = JSON.parse(payload) as {
            usage?: { completion_tokens?: number }
            choices?: Array<{ delta?: { content?: string } }>
          }
          if (parsed.usage?.completion_tokens) {
            usageCompletionTokens = parsed.usage.completion_tokens
          }
          const content = parsed.choices?.[0]?.delta?.content
          if (content) {
            if (firstTokAt === null) firstTokAt = performance.now()
            chunkCount++
            cb.onDelta(content)
          }
        } catch {
          // ignore malformed partial SSE chunk
        }
      }
    }
    const tEnd = performance.now()
    const totalMs = Math.max(1, tEnd - t0)
    const ttftMs = firstTokAt !== null ? firstTokAt - t0 : totalMs
    const genSec = Math.max(0.001, (tEnd - (firstTokAt ?? tEnd)) / 1000)
    const tokens = usageCompletionTokens || chunkCount
    cb.onDone({
      ttftMs,
      totalMs,
      tokens,
      tokPerSec: tokens > 1 ? (tokens - 1) / genSec : tokens / (totalMs / 1000),
    })
  } catch (err) {
    if ((err as { name?: string })?.name === "AbortError") {
      cb.onError("Cancelled")
    } else {
      cb.onError(String(err))
    }
  }
}

export function needsMediumReasoning(modelOrTarget: string): boolean {
  return /qwen\s*3[._-]?8/i.test(modelOrTarget)
}

export interface EndpointInfo {
  host: string
  port: number
  localProbeHost: string
  localBaseUrl: string
  isRemoteReachable: boolean
  bindWarning: string
  modelId: string
  apiKey: string
  reasoningFlag: string
  openAiBaseUrl: string
  anthropicBaseUrl: string
  anthropicMessagesUrl: string
  dashboardUrl: string
  portlessBaseUrl: string
  httpsTailnetUrl: string
  httpsTailnetBaseUrl: string
  localOmhProfile: string
  localOmhCmd: string
  remoteOmhCmd: string
  curlCmd: string
}

export function buildEndpointInfo(cfg: RadTuiUserConfig, tel: TelemetrySnapshot): EndpointInfo {
  const port = tel.serverRunning && tel.serverPort > 0 ? tel.serverPort : cfg.port
  const localProbeHost = tel.serverRunning ? getLocalProbeHost(tel.serverHost) : "127.0.0.1"
  const httpsTailnetUrl = tel.tailscaleHttpsUrl ? tel.tailscaleHttpsUrl.replace(/\/$/, "") : ""
  const httpsTailnetBaseUrl = httpsTailnetUrl ? `${httpsTailnetUrl}/v1` : ""

  let host = "127.0.0.1"
  let isRemoteReachable = false
  let bindWarning = ""

  if (tel.serverRunning || tel.healthOk) {
    if (tel.serverHost === "127.0.0.1" && !httpsTailnetUrl) {
      host = "127.0.0.1"
      isRemoteReachable = false
      bindWarning =
        "Bound to 127.0.0.1 (localhost only) — expose securely via 'radtui https enable' (Tailscale TLS) or restart with '--tailnet'/'--lan'."
    } else if (tel.serverHost === "127.0.0.1" && httpsTailnetUrl) {
      host = tel.tailscaleDnsName || tel.tailscaleIp || "127.0.0.1"
      isRemoteReachable = true
      bindWarning = ""
    } else if (tel.serverHost === "0.0.0.0" || tel.serverHost === "::") {
      host =
        cfg.bindMode === "tailnet" && tel.tailscaleIp
          ? tel.tailscaleIp
          : tel.lanIp && tel.lanIp !== "127.0.0.1"
            ? tel.lanIp
            : tel.tailscaleIp || "127.0.0.1"
      isRemoteReachable = true
    } else {
      host = tel.serverHost
      isRemoteReachable = true
    }
  } else {
    host =
      cfg.bindMode === "tailnet" && tel.tailscaleIp
        ? tel.tailscaleIp
        : cfg.bindMode === "lan" && tel.lanIp
          ? tel.lanIp
          : "127.0.0.1"
    isRemoteReachable = false
    bindWarning =
      "Server is stopped — start with 'radtui start fleet' (or 'radtui service install --fleet && radtui service start')."
  }

  const inferredFromTarget =
    tel.serverTarget === "gemma4"
      ? "gemma4-e4b-w4a8"
      : tel.serverTarget === "qwen4" || tel.serverTarget === "qwen4-df2"
        ? "qwen4-35b-a3b-iq6r"
        : tel.serverTarget === "qwen38" || tel.serverTarget === "fleet"
          ? "qwen3.8-27b-iq3r-s-v4"
          : ""
  const modelId = tel.loadedModelId || inferredFromTarget || "qwen3.8-27b-iq3r-s-v4"
  const apiKey = cfg.apiKey.trim() || process.env.RADIANCE_API_KEY || ""
  const reasoningFlag = needsMediumReasoning(`${tel.serverTarget} ${modelId}`) ? "--reasoning medium" : ""

  const openAiBaseUrl = httpsTailnetBaseUrl || `http://${host}:${port}/v1`
  const anthropicBaseUrl = httpsTailnetUrl || `http://${host}:${port}`
  const anthropicMessagesUrl = `${anthropicBaseUrl}/v1/messages`
  const dashboardUrl = `${anthropicBaseUrl}/`
  const portlessBaseUrl = tel.portlessUrl ? `${tel.portlessUrl.replace(/\/$/, "")}/v1` : ""

  const omhDir = cfg.omhProfileDir || PATHS.omhProfileDir
  const localOmhProfile = existsSync(omhDir) ? omhDir : PATHS.hermesHomeDefault
  const localBaseUrl = portlessBaseUrl || `http://${localProbeHost}:${port}/v1`
  const reasonSuffix = reasoningFlag ? ` ${reasoningFlag}` : ""
  const keyArg = apiKey || "local"

  const localOmhCmd = `HERMES_HOME=${localOmhProfile} hermes chat --provider custom --base-url ${localBaseUrl} --api-key ${keyArg} -m ${modelId}${reasonSuffix}`
  const remoteOmhCmd = `hermes chat --provider custom --base-url ${openAiBaseUrl} --api-key ${keyArg} -m ${modelId}${reasonSuffix}`
  const curlCmd = apiKey
    ? `curl ${openAiBaseUrl}/models -H "Authorization: Bearer ${apiKey}"`
    : `curl ${openAiBaseUrl}/models`

  return {
    host,
    port,
    localProbeHost,
    localBaseUrl,
    isRemoteReachable,
    bindWarning,
    modelId,
    apiKey,
    reasoningFlag,
    openAiBaseUrl,
    anthropicBaseUrl,
    anthropicMessagesUrl,
    dashboardUrl,
    portlessBaseUrl,
    httpsTailnetUrl,
    httpsTailnetBaseUrl,
    localOmhProfile,
    localOmhCmd,
    remoteOmhCmd,
    curlCmd,
  }
}

export async function reloadFleetApi(
  cfg: RadTuiUserConfig,
  tel: TelemetrySnapshot,
): Promise<{ ok: boolean; status: number; message: string }> {
  const port = tel.serverRunning && tel.serverPort > 0 ? tel.serverPort : cfg.port
  const probeHost = getLocalProbeHost(tel.serverHost)
  const headers: Record<string, string> = {}
  const apiKey = cfg.apiKey.trim() || process.env.RADIANCE_API_KEY || ""
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`
  try {
    const resp = await fetch(`http://${probeHost}:${port}/admin/reload`, {
      method: "POST",
      headers,
      signal: AbortSignal.timeout(15000),
    })
    const body = await resp.text()
    return { ok: resp.ok, status: resp.status, message: body.trim() || `HTTP ${resp.status}` }
  } catch (err) {
    return { ok: false, status: 0, message: String(err) }
  }
}

export async function manageFleetModel(
  cfg: RadTuiUserConfig,
  tel: TelemetrySnapshot,
  modelId: string,
  action: "load" | "unload" | "park",
): Promise<{ ok: boolean; status: number; message: string }> {
  const port = tel.serverRunning && tel.serverPort > 0 ? tel.serverPort : cfg.port
  const probeHost = getLocalProbeHost(tel.serverHost)
  const headers: Record<string, string> = {}
  const apiKey = cfg.apiKey.trim() || process.env.RADIANCE_API_KEY || ""
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`
  const timeoutMs = action === "load" ? 310_000 : 45_000
  try {
    const resp = await fetch(
      `http://${probeHost}:${port}/admin/models/${encodeURIComponent(modelId)}/${action}`,
      {
        method: "POST",
        headers,
        signal: AbortSignal.timeout(timeoutMs),
      },
    )
    const body = await resp.text()
    return { ok: resp.ok, status: resp.status, message: body.trim() || `HTTP ${resp.status}` }
  } catch (err) {
    return { ok: false, status: 0, message: String(err) }
  }
}

export async function manageTailscaleHttps(
  action: "enable" | "disable" | "status",
  localPort: number,
  httpsPort = 8443,
): Promise<{ ok: boolean; url: string; output: string }> {
  try {
    if (action === "enable") {
      const { stdout, stderr } = await execFileAsync(
        "tailscale",
        ["serve", "--bg", `--https=${httpsPort}`, `http://127.0.0.1:${localPort}`],
        { timeout: 10_000 },
      )
      const { stdout: statusJson } = await execFileAsync("tailscale", ["serve", "status", "--json"], { timeout: 2500 })
      const url = parseTailscaleServeHttpsUrl(statusJson, localPort)
      return { ok: true, url, output: [stdout.trim(), stderr.trim()].filter(Boolean).join("\n") }
    }
    if (action === "disable") {
      const { stdout, stderr } = await execFileAsync(
        "tailscale",
        ["serve", `--https=${httpsPort}`, "off"],
        { timeout: 10_000 },
      )
      return { ok: true, url: "", output: [stdout.trim(), stderr.trim()].filter(Boolean).join("\n") }
    }
    const { stdout: statusJson } = await execFileAsync("tailscale", ["serve", "status", "--json"], { timeout: 2500 })
    const url = parseTailscaleServeHttpsUrl(statusJson, localPort)
    const { stdout: statusText } = await execFileAsync("tailscale", ["serve", "status"], { timeout: 2500 })
    return { ok: true, url, output: statusText.trim() }
  } catch (err) {
    const e = err as { stderr?: string; stdout?: string; message?: string }
    const msg = [e.stderr, e.stdout, e.message].filter(Boolean).join("\n").trim() || String(err)
    return { ok: false, url: "", output: msg }
  }
}

export function buildOmhConfigSnippets(
  cfg: RadTuiUserConfig,
  tel: TelemetrySnapshot,
): { localYaml: string; remoteYaml: string; notes: string[] } {
  const info = buildEndpointInfo(cfg, tel)
  const localBase = info.portlessBaseUrl || `http://127.0.0.1:${info.port}/v1`
  const remoteHost = tel.tailscaleIp || info.host || "<workstation-ip>"
  const remoteBase = info.httpsTailnetBaseUrl || `http://${remoteHost}:${info.port}/v1`
  const reasoningNote = needsMediumReasoning(info.modelId)
    ? "For qwen3.8-27b-iq3r-s-v4, set reasoning_effort: medium (or pass --reasoning medium) so Hermes avoids HTTP 400 on high."
    : "Model accepts standard reasoning_effort."

  const localYaml = [
    "# Add under custom_providers: in ~/.hermes/profiles/omh-tui/config.yaml",
    "  - name: Radiance Local (RX 9060 XT)",
    `    base_url: ${localBase}`,
    "    key_env: RADIANCE_API_KEY",
    `    model: ${info.modelId}`,
    "",
    "# Optional: expose live radtui controls via MCP under mcp_servers:",
    "  radtui:",
    "    command: radtui",
    "    args:",
    "      - mcp",
  ].join("\n")

  const remoteYaml = [
    "# On your second workstation (~/.hermes/profiles/omh-tui/config.yaml):",
    "  - name: Radiance RX 9060 XT (Tailnet)",
    `    base_url: ${remoteBase}`,
    "    key_env: RADIANCE_API_KEY",
    `    model: ${info.modelId}`,
    ...(needsMediumReasoning(info.modelId) ? ["# Note: set agent.reasoning_effort: medium or pass --reasoning medium"] : []),
  ].join("\n")

  return {
    localYaml,
    remoteYaml,
    notes: [
      "Keys use env var RADIANCE_API_KEY instead of storing plaintext secrets in YAML.",
      reasoningNote,
    ],
  }
}

export interface ApiTestResult {
  ok: boolean
  healthOk: boolean
  modelsOk: boolean
  statsOk: boolean
  statusCode: number
  modelId: string
  ttftMs: number
  totalMs: number
  tokens: number
  tokPerSec: number
  replyPreview: string
  error: string
}

export function computeStreamStats(
  t0: number,
  firstTokAt: number | null,
  tEnd: number,
  tokens: number,
): { ttftMs: number; totalMs: number; tokens: number; tokPerSec: number } {
  const totalMs = Math.max(1, tEnd - t0)
  const ttftMs = firstTokAt !== null ? firstTokAt - t0 : totalMs
  const genMs = firstTokAt !== null ? tEnd - firstTokAt : 0
  const tokPerSec =
    firstTokAt !== null && genMs >= 20
      ? tokens > 1
        ? (tokens - 1) / (genMs / 1000)
        : tokens / (genMs / 1000)
      : tokens / (totalMs / 1000)
  return { ttftMs, totalMs, tokens, tokPerSec }
}

export async function testRadianceApi(cfg: RadTuiUserConfig, tel: TelemetrySnapshot): Promise<ApiTestResult> {
  const port = tel.serverRunning && tel.serverPort > 0 ? tel.serverPort : cfg.port
  const probeHost = tel.serverRunning ? getLocalProbeHost(tel.serverHost) : "127.0.0.1"
  const baseRoot = `http://${probeHost}:${port}`
  const effectiveKey = cfg.apiKey.trim() || process.env.RADIANCE_API_KEY || ""
  const authHeaders: Record<string, string> = {}
  if (effectiveKey) authHeaders.Authorization = `Bearer ${effectiveKey}`

  let healthOk = false
  let modelsOk = false
  let statsOk = false
  let statusCode = 0
  let modelId = tel.loadedModelId || ""

  try {
    const hResp = await fetch(`${baseRoot}/health`, { signal: AbortSignal.timeout(2500) })
    healthOk = hResp.ok
  } catch (err) {
    return {
      ok: false,
      healthOk: false,
      modelsOk: false,
      statsOk: false,
      statusCode: 0,
      modelId,
      ttftMs: 0,
      totalMs: 0,
      tokens: 0,
      tokPerSec: 0,
      replyPreview: "",
      error: `Cannot reach ${baseRoot}/health: ${String(err)}`,
    }
  }

  try {
    const mResp = await fetch(`${baseRoot}/v1/models`, {
      headers: authHeaders,
      signal: AbortSignal.timeout(2500),
    })
    statusCode = mResp.status
    if (mResp.ok) {
      const mJson = (await mResp.json()) as { data?: Array<{ id?: string }> }
      modelId = mJson.data?.[0]?.id || modelId || "qwen3.8-27b-iq3r-s-v4"
      modelsOk = true
    } else {
      return {
        ok: false,
        healthOk,
        modelsOk: false,
        statsOk: false,
        statusCode,
        modelId,
        ttftMs: 0,
        totalMs: 0,
        tokens: 0,
        tokPerSec: 0,
        replyPreview: "",
        error: statusCode === 401 || statusCode === 403 ? "Unauthorized (API password required)" : `HTTP ${statusCode} from /v1/models`,
      }
    }
  } catch (err) {
    return {
      ok: false,
      healthOk,
      modelsOk: false,
      statsOk: false,
      statusCode,
      modelId,
      ttftMs: 0,
      totalMs: 0,
      tokens: 0,
      tokPerSec: 0,
      replyPreview: "",
      error: `Failed /v1/models: ${String(err)}`,
    }
  }

  try {
    const sResp = await fetch(`${baseRoot}/stats`, {
      headers: authHeaders,
      signal: AbortSignal.timeout(2500),
    })
    statsOk = sResp.ok
  } catch {
    statsOk = false
  }

  let reply = ""
  let streamErr = ""
  let doneStats = { ttftMs: 0, totalMs: 0, tokens: 0, tokPerSec: 0 }
  const t0 = performance.now()
  let firstTokAt: number | null = null
  let chunks = 0
  let usageTokens = 0

  try {
    const body = {
      model: modelId,
      messages: [{ role: "user", content: "Reply with exactly: OK" }],
      temperature: 0,
      max_tokens: 24,
      stream: true,
      stream_options: { include_usage: true },
      ...(needsMediumReasoning(modelId) ? { reasoning_effort: "medium" } : {}),
    }
    const cResp = await fetch(`${baseRoot}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...authHeaders },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(30000),
    })
    statusCode = cResp.status
    if (!cResp.ok || !cResp.body) {
      const txt = await cResp.text().catch(() => cResp.statusText)
      return {
        ok: false,
        healthOk,
        modelsOk,
        statsOk,
        statusCode,
        modelId,
        ttftMs: 0,
        totalMs: 0,
        tokens: 0,
        tokPerSec: 0,
        replyPreview: "",
        error: `HTTP ${statusCode}: ${txt.slice(0, 180)}`,
      }
    }
    const reader = cResp.body.getReader()
    const decoder = new TextDecoder()
    let buf = ""
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      buf += decoder.decode(value, { stream: true })
      let idx: number
      while ((idx = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, idx).trim()
        buf = buf.slice(idx + 1)
        if (!line.startsWith("data:")) continue
        const payload = line.slice(5).trim()
        if (payload === "[DONE]") continue
        try {
          const parsed = JSON.parse(payload) as {
            usage?: { completion_tokens?: number }
            choices?: Array<{ delta?: { content?: string; reasoning_content?: string; reasoning?: string } }>
          }
          if (parsed.usage?.completion_tokens) usageTokens = parsed.usage.completion_tokens
          const d = parsed.choices?.[0]?.delta
          const anyTok = d?.content || d?.reasoning_content || d?.reasoning
          if (anyTok) {
            if (firstTokAt === null) firstTokAt = performance.now()
            chunks++
          }
          if (d?.content) {
            reply += d.content
          }
        } catch {
          // ignore partial chunk
        }
      }
    }
    const tEnd = performance.now()
    const tokens = usageTokens || chunks
    doneStats = computeStreamStats(t0, firstTokAt, tEnd, tokens)
  } catch (err) {
    streamErr = String(err)
  }

  return {
    ok: healthOk && modelsOk && !streamErr,
    healthOk,
    modelsOk,
    statsOk,
    statusCode,
    modelId,
    ttftMs: doneStats.ttftMs,
    totalMs: doneStats.totalMs,
    tokens: doneStats.tokens,
    tokPerSec: doneStats.tokPerSec,
    replyPreview: reply.trim().replace(/\s+/g, " ").slice(0, 80),
    error: streamErr,
  }
}

export interface DoctorCheck {
  id: string
  category: string
  status: "pass" | "warn" | "fail"
  summary: string
  fixHint?: string
}

function isPortListening(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = createConnection({ host: "127.0.0.1", port })
    const finish = (open: boolean) => {
      sock.destroy()
      resolve(open)
    }
    sock.setTimeout(250)
    sock.once("connect", () => finish(true))
    sock.once("timeout", () => finish(false))
    sock.once("error", () => finish(false))
  })
}

async function whichBin(name: string): Promise<boolean> {
  try {
    await execFileAsync("which", [name], { timeout: 500 })
    return true
  } catch {
    return false
  }
}

export async function runDoctorChecks(cfg: RadTuiUserConfig, tel: TelemetrySnapshot): Promise<DoctorCheck[]> {
  const checks: DoctorCheck[] = []

  // 1. Radiance binaries & tune cache
  const hasRadiances = existsSync(PATHS.radianceBin) && existsSync(PATHS.radConvertBin) && existsSync(PATHS.serveScript)
  const tuneFile = join(PATHS.deployDir, "gfx1200-x1-AMD_Radeon_RX_9060_XT.tune")
  const hasTune = existsSync(tuneFile)
  checks.push({
    id: "radiance-bins",
    category: "Radiance Engine",
    status: hasRadiances ? (hasTune ? "pass" : "warn") : "fail",
    summary: hasRadiances
      ? `radiance + rad-convert + rx9060xt-serve.sh present${hasTune ? " (gfx1200 tune cached)" : " (tune file missing)"}`
      : "Missing Radiance binary or rx9060xt-serve.sh",
    fixHint: hasRadiances
      ? hasTune
        ? undefined
        : `Run rad-tune or check ${PATHS.deployDir}`
      : `Rebuild Radiance at ${PATHS.radianceRoot}`,
  })

  // 2. Model storage drives + discovery
  const roots = discoverModelRoots()
  const presets = discoverPresets()
  const recipes = discoverRecipes()
  const sources = discoverConvertSources(recipes)
  const extraRadCount = presets.filter((p) => p.sourceType === "rad").length
  const tunedCount = presets.filter((p) => p.sourceType === "preset").length
  checks.push({
    id: "model-drives",
    category: "Model Storage",
    status: roots.length >= 2 ? "pass" : roots.length === 1 ? "warn" : "fail",
    summary: `${roots.length} model root(s) mounted (${tunedCount} presets, ${extraRadCount} extra .rad, ${sources.length} convert sources)`,
    fixHint:
      roots.length >= 2
        ? undefined
        : "Mount your model SSD(s) or set RADIANCE_RAD_DIR / RADIANCE_MODEL_DIRS so presets and conversion sources are visible.",
  })

  // 3. GPU VRAM & competing inference ports
  const usedGB = (tel.vramUsedBytes / 1024 ** 3).toFixed(2)
  const totalGB = (tel.vramTotalBytes / 1024 ** 3).toFixed(2)
  const [p8097, p8098, p8099] = await Promise.all([isPortListening(8097), isPortListening(8098), isPortListening(8099)])
  const competing: string[] = []
  if (p8097) competing.push("8097 (llama-router)")
  if (p8099) competing.push("8099 (rxinfer)")
  if (p8098 && !tel.serverRunning) competing.push("8098 (unknown process)")
  const vramHighIdle = !tel.serverRunning && tel.vramUsedBytes > 3.8 * 1024 ** 3
  checks.push({
    id: "gpu-vram-ports",
    category: "GPU & Ports",
    status: competing.length > 0 || vramHighIdle ? "warn" : "pass",
    summary: `RX 9060 XT VRAM ${usedGB}/${totalGB} GB · Port 8098 ${p8098 ? (tel.serverRunning ? "active (Radiance)" : "busy") : "free"}${competing.length ? ` · Other active: ${competing.join(", ")}` : ""}`,
    fixHint:
      competing.length > 0
        ? "Stop competing local servers (rxinfer stop / systemctl --user stop llama-router) before starting large 64K models like Qwen 3.8 27B or Qwen 4."
        : vramHighIdle
          ? "Check GPU processes with rocm-smi before launching a 14+ GB model."
          : undefined,
  })

  // 4. RLIMIT_MEMLOCK
  let memlockDesc = "unknown"
  let memlockOk = true
  try {
    const limits = readFileSync("/proc/self/limits", "utf8")
    const line = limits.split("\n").find((l) => l.startsWith("Max locked memory"))
    if (line) {
      const parts = line.replace("Max locked memory", "").trim().split(/\s+/)
      const soft = parts[0] ?? "unknown"
      memlockDesc = soft
      if (soft !== "unlimited" && Number(soft) < 1024 * 1024 * 1024) {
        memlockOk = false
      }
    }
  } catch {
    // ignore
  }
  checks.push({
    id: "rlimit-memlock",
    category: "Pinned RAM Limit",
    status: memlockOk ? "pass" : "warn",
    summary: `Max locked memory (RLIMIT_MEMLOCK): ${memlockDesc}`,
    fixHint: memlockOk ? undefined : "Low memlock limit can restrict pinned host RAM for MoE offloading (ulimit -l unlimited).",
  })

  // 5. Tailscale & UFW firewall readiness
  let ufwNote = "firewall status unknown"
  let ufwWarn = false
  try {
    const { stdout } = await execFileAsync("ufw", ["status"], { timeout: 800 })
    if (/inactive/i.test(stdout)) {
      ufwNote = "ufw inactive"
    } else if (stdout.includes(String(cfg.port))) {
      ufwNote = `ufw allows port ${cfg.port}`
    } else {
      ufwNote = `ufw active (port ${cfg.port} not listed)`
      ufwWarn = true
    }
  } catch {
    ufwNote = "ufw requires sudo to inspect"
    ufwWarn = cfg.bindMode !== "localhost"
  }
  checks.push({
    id: "network-tailscale",
    category: "Tailscale & Firewall",
    status: tel.tailscaleOnline && !ufwWarn ? "pass" : tel.tailscaleOnline || cfg.bindMode === "localhost" ? "warn" : "warn",
    summary: `${tel.tailscaleOnline ? `Tailscale online (${tel.tailscaleHost} · ${tel.tailscaleIp}, ${tel.tailscalePeers.filter((p) => p.online).length} peers online)` : "Tailscale offline"} · ${ufwNote}`,
    fixHint:
      !tel.tailscaleOnline
        ? "Run 'tailscale up' to connect your second workstation."
        : ufwWarn
          ? `If remote clients time out on port ${cfg.port}, run: sudo ufw allow in on tailscale0 to any port ${cfg.port} proto tcp`
          : undefined,
  })

  // 6. OMH & Hermes integration
  const [hasOmh, hasHermes] = await Promise.all([whichBin("omh"), whichBin("hermes")])
  const profileDir = cfg.omhProfileDir || PATHS.omhProfileDir
  const hasOmhProfile = existsSync(join(profileDir, "config.yaml"))
  let reasoningHighWarn = false
  if (hasOmhProfile) {
    try {
      const yaml = readFileSync(join(profileDir, "config.yaml"), "utf8")
      reasoningHighWarn = /^\s*reasoning_effort:\s*high\b/m.test(yaml)
    } catch {
      // ignore
    }
  }
  checks.push({
    id: "omh-hermes",
    category: "OMH & Hermes",
    status: !hasHermes ? "fail" : hasOmh && hasOmhProfile ? (reasoningHighWarn ? "warn" : "pass") : "warn",
    summary: `omh: ${hasOmh ? "installed" : "missing"}, hermes: ${hasHermes ? "installed" : "missing"}, profile omh-tui: ${hasOmhProfile ? "ready" : "missing"}${reasoningHighWarn ? " (default reasoning_effort=high)" : ""}`,
    fixHint: !hasHermes
      ? "Install hermes CLI before running 'radtui omh'."
      : reasoningHighWarn
        ? "Note: omh-tui defaults to reasoning_effort=high; 'radtui omh' automatically passes '--reasoning medium' when serving Qwen 3.8 27B."
        : undefined,
  })

  // 7. Vercel Labs portless
  const hasPortless = existsSync(PATHS.portlessBin)
  checks.push({
    id: "portless",
    category: "Named Local URL (portless)",
    status: hasPortless ? "pass" : "warn",
    summary: hasPortless
      ? tel.portlessUrl
        ? `portless installed · active route at ${tel.portlessUrl}/v1`
        : "portless installed · inactive (start with 'radtui proxy start')"
      : "portless binary not found in node_modules",
    fixHint: hasPortless ? undefined : "Run 'npm install portless' in radiance-tui.",
  })

  // 8. Hugging Face CLI (hf)
  const hfStatus = await checkHfCli()
  const freeLabel =
    hfStatus.freeBytes !== null
      ? hfStatus.freeBytes >= 1024 ** 4
        ? `${(hfStatus.freeBytes / 1024 ** 4).toFixed(2)} TB free`
        : `${(hfStatus.freeBytes / 1024 ** 3).toFixed(0)} GB free`
      : "USB drive not mounted"
  checks.push({
    id: "hf-cli",
    category: "Hugging Face CLI (hf)",
    status: hfStatus.installed && hfStatus.user ? "pass" : hfStatus.installed ? "warn" : "warn",
    summary: hfStatus.installed
      ? `hf installed (${hfStatus.user ? `logged in as ${hfStatus.user}` : "anonymous"}) · USB download target: ${freeLabel}`
      : "hf CLI not found on PATH",
    fixHint: !hfStatus.installed
      ? "Install Hugging Face CLI: pip install -U huggingface_hub"
      : !hfStatus.user
        ? "Run 'hf auth login' if downloading gated/private repos."
        : undefined,
  })

  // 9. Vallum PQC (optional)
  checks.push({
    id: "vallum",
    category: "Vallum PQC Tunnel",
    status: tel.vallumAvailable ? "pass" : "warn",
    summary: tel.vallumAvailable
      ? "vallum-demo installed and ready"
      : "vallum-demo not installed yet (optional — Tailscale works directly today)",
    fixHint: tel.vallumAvailable
      ? undefined
      : "When ready: cargo install --git https://github.com/KidIkaros/vallum-protocol vallum-demo",
  })

  // 9. Native compiler (clang for scriptc)
  const hasClang = await whichBin("clang")
  const hasNativeBin = existsSync(PATHS.nativeBin)
  checks.push({
    id: "native-scriptc",
    category: "Native Binary (scriptc)",
    status: hasClang && hasNativeBin ? "pass" : "warn",
    summary: `clang: ${hasClang ? "installed" : "not installed"}, dist/radtui: ${hasNativeBin ? "built" : "not built (Node runner works normally)"}`,
    fixHint: hasClang
      ? hasNativeBin
        ? undefined
        : "Run 'npm run build:native' in radiance-tui."
      : `Optional native build requires clang: sudo apt install -y clang && npm --prefix ${PATHS.appRoot} run build:native`,
  })

  return checks
}

export function generateSystemdUnit(opts: { preset: string; bindFlag: string; port: number }): string {
  const radtuiEntry = join(PATHS.appRoot, "src", "index.ts")
  const execFlags = [opts.preset || "qwen38", opts.bindFlag || "--lan", "--port", String(opts.port || 8098)].join(" ")
  return `[Unit]
Description=Radiance RX 9060 XT Inference Server (${opts.preset || "qwen38"})
After=network-online.target

[Service]
Type=forking
PIDFile=${PATHS.pidFile}
WorkingDirectory=${PATHS.appRoot}
EnvironmentFile=-${PATHS.envFile}
ExecStart=/usr/bin/env node --no-warnings ${radtuiEntry} start ${execFlags}
ExecStop=/usr/bin/env node --no-warnings ${radtuiEntry} stop
TimeoutStartSec=180
TimeoutStopSec=45
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
`
}
