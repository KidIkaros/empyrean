import { type ChildProcess, execFile, spawn } from "node:child_process"
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync } from "node:fs"
import { createConnection } from "node:net"
import { basename, dirname, join } from "node:path"
import { promisify } from "node:util"
import { type BindMode, discoverModelRoots, PATHS, type RadTuiUserConfig, type VallumSettings } from "./config.ts"
import { checkHfCli } from "./hf.ts"
import { findRadcoreBin, type RadcoreTelemetryPayload, runRadcoreTelemetry } from "./radcore.ts"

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
  kvTokensMax: number
  maxNumSeqs: number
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

export type KvCapacitySeverity = "unknown" | "ok" | "tight" | "starved"

export interface KvCapacityAssessment {
  severity: KvCapacitySeverity
  /** How many full-length (max_model_len) sessions the live KV cache can hold. */
  fullSessionsFit: number
  /** kvTokensTotal / (maxModelLen × maxNumSeqs) — the server's own "backing of the worst case". */
  worstCaseRatio: number
  kvTokensTotal: number
  maxModelLen: number
  maxNumSeqs: number
  message: string
}

/**
 * Assess whether the live KV cache can actually hold what the config promises.
 * Radiance sizes weights first and gives the elastic KV cache whatever VRAM is
 * left — so a model can load "successfully" yet starve the cache until real
 * (long) prompts hard-fail OOM at request time. This is the check that should
 * have been surfaced: it compares live capacity against configured worst case.
 */
export function assessKvCapacity(
  stats: Pick<LiveRadianceStats, "kvTokensTotal" | "maxNumSeqs"> | null | undefined,
  maxModelLen: number,
): KvCapacityAssessment {
  const base: KvCapacityAssessment = {
    severity: "unknown",
    fullSessionsFit: 0,
    worstCaseRatio: 0,
    kvTokensTotal: stats?.kvTokensTotal ?? 0,
    maxModelLen,
    maxNumSeqs: stats?.maxNumSeqs ?? 0,
    message: "",
  }
  if (!stats || stats.kvTokensTotal <= 0 || maxModelLen <= 0) return base
  const seqs = stats.maxNumSeqs > 0 ? stats.maxNumSeqs : 1
  const fullSessionsFit = stats.kvTokensTotal / maxModelLen
  const worstCaseRatio = stats.kvTokensTotal / (maxModelLen * seqs)
  const kTok = Math.round(stats.kvTokensTotal / 1024)
  const kLen = Math.round(maxModelLen / 1024)

  if (fullSessionsFit >= seqs) {
    return {
      ...base,
      severity: "ok",
      fullSessionsFit,
      worstCaseRatio,
      maxNumSeqs: seqs,
      message: `KV cache holds ${kTok}K tokens — fits worst case (${seqs}× ${kLen}K sessions)`,
    }
  }
  if (fullSessionsFit >= 1) {
    return {
      ...base,
      severity: "tight",
      fullSessionsFit,
      worstCaseRatio,
      maxNumSeqs: seqs,
      message: `KV cache holds ${kTok}K tokens — ${fullSessionsFit.toFixed(1)} full-length sessions fit, but not ${seqs} concurrent ones`,
    }
  }
  return {
    ...base,
    severity: "starved",
    fullSessionsFit,
    worstCaseRatio,
    maxNumSeqs: seqs,
    message: `KV cache holds only ${kTok}K tokens — even ONE full ${kLen}K session cannot fit; long prompts will fail OOM. Lower ctx, use a smaller kv-cache-dtype, or free VRAM.`,
  }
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
  gpuBusyPercent?: number | null
  gpuTempC?: number | null
  gpuPowerWatts?: number | null
  decodeTpsHistory?: number[]
  vramGiBHistory?: number[]
  ufwEnabled?: boolean
  tunnelRunning?: boolean
  tunnelMode?: string
  tunnelSuite?: string
  tunnelPublicLine?: string
  tunnelAuthorizedPeers?: number
  tunnelListenAddr?: string
  tunnelTargetAddr?: string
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
  fleetPriority?: number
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
  compatible?: boolean
  incompatibleReason?: string
  extraQuantFlags?: string[]
}

export interface RecipeItem {
  name: string
  path: string
  summary: string
  requiresCalib?: boolean
  requiresImatrix?: boolean
  requiredSetFlags?: string[]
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
    kvTokensMax: num("kv_tokens_max"),
    maxNumSeqs: num("max_num_seqs"),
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

export function radcorePayloadToTelemetry(
  payload: RadcoreTelemetryPayload,
  prev: TelemetrySnapshot | null,
  portlessUrl = "",
): TelemetrySnapshot {
  const fleet = payload.radiance.fleet ? parseFleetStatus(payload.radiance.fleet) : null
  const liveStats = payload.radiance.stats ? parseRadianceStats(payload.radiance.stats) : null
  const decodeSample = liveStats?.decodeTps ?? 0
  const vramGiB = Number((payload.gpu.vram_used_bytes / 1024 ** 3).toFixed(2))
  const prevDecode = prev?.decodeTpsHistory ?? []
  const prevVram = prev?.vramGiBHistory ?? []
  const decodeTpsHistory = [...prevDecode, Number(decodeSample.toFixed(1))].slice(-40)
  const vramGiBHistory = [...prevVram, vramGiB].slice(-40)

  return {
    timestamp: payload.timestamp_ms || Date.now(),
    vramUsedBytes: payload.gpu.vram_used_bytes,
    vramTotalBytes: payload.gpu.vram_total_bytes || 17095983104,
    vramRatio: payload.gpu.vram_ratio,
    serverRunning: payload.radiance.server_running,
    serverPid: payload.radiance.server_pid,
    serverTarget: payload.radiance.server_target,
    serverHost: payload.radiance.server_host || "127.0.0.1",
    serverPort: payload.radiance.server_port,
    healthOk: payload.radiance.health_ok,
    authRequired: payload.radiance.auth_required,
    apiReady: payload.radiance.api_ready,
    loadedModelId: payload.radiance.loaded_model_id,
    loadedMaxCtx: payload.radiance.loaded_max_ctx,
    loadSeconds: payload.radiance.load_seconds,
    liveStats,
    fleet,
    portlessUrl,
    tailscaleOnline: payload.network.tailscale_online,
    tailscaleIp: payload.network.tailscale_ip,
    tailscaleHost: payload.network.tailscale_host,
    tailscaleDnsName: payload.network.tailscale_dns_name,
    tailscaleHttpsUrl: payload.network.tailscale_https_url,
    tailscalePeers: payload.network.tailscale_peers ?? [],
    lanIp: payload.network.lan_ip || "127.0.0.1",
    vallumAvailable: Boolean(findRadcoreBin()) || Boolean(payload.tunnel?.public_line),
    gpuBusyPercent: payload.gpu.gpu_busy_percent,
    gpuTempC: payload.gpu.temp_c,
    gpuPowerWatts: payload.gpu.power_watts,
    decodeTpsHistory,
    vramGiBHistory,
    ufwEnabled: payload.network.ufw_enabled,
    tunnelRunning: payload.tunnel.running,
    tunnelMode: payload.tunnel.active_mode,
    tunnelSuite: payload.tunnel.suite,
    tunnelPublicLine: payload.tunnel.public_line,
    tunnelAuthorizedPeers: payload.tunnel.authorized_peer_count,
    tunnelListenAddr: payload.tunnel.listen_addr,
    tunnelTargetAddr: payload.tunnel.target_addr,
  }
}

export async function pollTelemetry(
  fallbackPort: number,
  apiKey = "",
  vallumBin = "vallum-demo",
  portlessName = "radiance",
): Promise<TelemetrySnapshot> {
  if (!process.env.RADTUI_NO_RADCORE && findRadcoreBin()) {
    const [rcPayload, portlessUrl] = await Promise.all([
      runRadcoreTelemetry(fallbackPort, apiKey || process.env.RADIANCE_API_KEY || ""),
      probePortlessUrl(portlessName),
    ])
    if (rcPayload) {
      return radcorePayloadToTelemetry(rcPayload, null, portlessUrl)
    }
  }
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
  let modelsData: Array<{ id?: string; max_model_len?: number; load_seconds?: number; parent?: string }> = []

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
          data?: Array<{ id?: string; max_model_len?: number; load_seconds?: number; parent?: string }>
        }
        modelsData = json.data ?? []
        const first = modelsData[0]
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
      // In fleet mode /v1/models lists every configured model (cold ones included), so the
      // first entry is arbitrary. Resolve the resident model's own max_model_len — matching
      // its canonical id or an alias entry pointing at it via `parent`.
      if (openFleetModel) {
        const entry =
          modelsData.find((m) => m.id === openFleetModel.id) ??
          modelsData.find((m) => m.parent === openFleetModel.id)
        if (entry?.max_model_len) loadedMaxCtx = entry.max_model_len
      }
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
  priority: number
  displayName: string
  role: string
  /** autotune's prediction of provisioned KV tokens (ctx x seqs at apply time), 0 when unknown */
  autotuneKvTokens: number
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
          priority: 0,
          displayName: "",
          role: "",
          autotuneKvTokens: 0,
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
      } else if (trimmed.startsWith("autotune-kv-tokens:")) {
        const n = Number(trimmed.slice(19).trim())
        if (Number.isFinite(n) && n > 0) cur.autotuneKvTokens = n
      } else if (trimmed.startsWith("max-model-len:")) {
        const n = Number(trimmed.slice(14).trim())
        if (Number.isFinite(n) && n > 0) cur.ctx = n
      } else if (trimmed.startsWith("kv-cache-dtype:")) {
        cur.kv = trimmed.slice(15).trim() || cur.kv
      } else if (trimmed.startsWith("placement:")) {
        cur.placement = trimmed.slice(10).trim() || cur.placement
      } else if (trimmed.startsWith("priority:")) {
        const n = Number(trimmed.slice(9).trim())
        if (Number.isFinite(n)) cur.priority = n
      } else if (trimmed.startsWith("display_name:")) {
        cur.displayName = trimmed.slice(13).trim().replace(/^['"]|['"]$/g, "")
      } else if (trimmed.startsWith("role:")) {
        cur.role = trimmed.slice(5).trim().replace(/^['"]|['"]$/g, "")
      }
    }
    if (cur) entries.push(cur)
    return entries
  } catch {
    return []
  }
}

/** The card's real total VRAM from sysfs — the same truth the driver reports,
 * no hardcoded fallback pretending to know the hardware. */
export function probeGpuVramTotalGiB(): number | null {
  try {
    for (const card of readdirSync("/sys/class/drm").filter((d) => /^card\d+$/.test(d))) {
      try {
        const raw = readFileSync(`/sys/class/drm/${card}/device/mem_info_vram_total`, "utf8").trim()
        const bytes = Number(raw)
        if (Number.isFinite(bytes) && bytes > 1024 ** 3) return Number((bytes / 1024 ** 3).toFixed(2))
      } catch {
        // card without vram info (integrated) — keep looking
      }
    }
  } catch {
    // not on linux or no drm — null falls back to a neutral note
  }
  return null
}

/** Aliases that name what a model is FOR, not the model itself. The canonical short id
 * (the thing users type and the hub displays) never comes from these role words. */
const GENERIC_ALIAS_ROLES = new Set(["default", "coding", "fast", "vision", "moe", "chat", "base", "small", "large", "primary"])

/** The user's own short name for a fleet entry: first non-role alias, else the entry id.
 * qwen38/gemma4/qwen4-df2 all resolve from production fleet.yaml exactly this way. */
export function canonicalFleetShortId(entry: FleetYamlEntry): string {
  const meaningful = entry.aliases.filter((a) => !GENERIC_ALIAS_ROLES.has(a.toLowerCase()))
  return meaningful[0] ?? entry.aliases[0] ?? entry.id
}

/** Noise tokens in container filenames that say nothing about the model's identity. */
const FILENAME_NOISE_TOKENS = new Set([
  "iq3r", "iq4r", "iq6r", "iq8r", "i4r", "i6r", "i8", "s", "v2", "v3", "v4", "v5",
  "w4a8", "bf16", "fp16", "f16", "highctx", "ple8", "rad",
])

/** Best-effort human title from a container filename when no display_name exists:
 * keeps family+size+drafter tokens, drops quant/version noise.
 * "qwen3.8-27b-iq3r-s-v4" -> "Qwen 3.8 27B", "gemma4-e4b-w4a8" -> "Gemma4 E4B" */
export function humanizeModelTitle(slug: string): string {
  /* split on dashes/underscores only: the dot in qwen3.8 or 1.7b is part of the token */
  const tokens = slug.replace(/\.rad$/, "").split(/[-_]+/).filter(Boolean)
  const kept: string[] = []
  for (const t of tokens) {
    const low = t.toLowerCase()
    if (FILENAME_NOISE_TOKENS.has(low)) continue
    if (/^\d+$/.test(t)) continue
    if (/^\d+(\.\d+)?b$/i.test(t)) {
      kept.push(t.toUpperCase()) // parameter size: 27b -> 27B
      continue
    }
    if (/^[a-z]+[\d.]*$/i.test(t)) {
      kept.push(t.length <= 2 ? t.toUpperCase() : t[0]!.toUpperCase() + t.slice(1))
      continue
    }
    kept.push(t)
  }
  return kept.join(" ") || slug
}

/** Every fact in the hub's presentation is sourced from measurement or config — never
 * hand-written text that goes stale the day the model is retuned. */
function buildPresetPresentation(input: {
  sizeGiB: number | null
  ctx: number
  kv: string
  placement: string
  vramTotalGiB: number
  benchDecode?: string
  benchScore?: string
  inFleet: boolean
  role: string
  drive: string
}): { badge: string; tagline: string; vramNote: string; summary: string } {
  const sizeText = input.sizeGiB !== null ? `${input.sizeGiB.toFixed(1)} GB` : "size unknown"
  const ctxK = `${Math.round(input.ctx / 1024)}K`
  const fitsVram = input.sizeGiB !== null && input.sizeGiB <= input.vramTotalGiB * 0.92
  const vramNote = input.sizeGiB !== null
    ? fitsVram
      ? `${sizeText} · fits VRAM (${input.vramTotalGiB.toFixed(0)} GB card)`
      : `${sizeText} · needs RAM offload`
    : `container not found on disk`
  const facts = [`${ctxK} ctx`, `${input.kv} KV`, sizeText]
  if (input.benchDecode) facts.push(`${input.benchDecode} measured`)
  const tagline = facts.join(" · ")
  const badge = input.role
    ? input.role[0]!.toUpperCase() + input.role.slice(1)
    : input.inFleet
      ? "Auto-Switch Ready"
      : `Local (${input.drive})`
  const fitText = fitsVram ? "runs fully in GPU memory" : "uses GPU + system RAM"
  const summary = `${ctxK} context, ${input.kv} KV cache, ${fitText}.${input.benchScore !== undefined ? ` Bench score ${input.benchScore}.` : ""}`
  return { badge, tagline, vramNote, summary }
}

export function discoverPresets(): PresetItem[] {
  const scorecard = loadBenchScorecard()
  const byLabel = new Map(scorecard.map((s) => [s.label, s]))
  const fleetEntries = parseFleetYamlModels(PATHS.fleetYaml)
  const fleetByPath = new Map(fleetEntries.map((e) => [e.radPath, e]))
  const fleetByBase = new Map(fleetEntries.filter((e) => e.radPath).map((e) => [basename(e.radPath), e]))
  const presets: PresetItem[] = []
  const usedIds = new Set<string>()

  const claimId = (base: string): string => {
    const slug = base.toLowerCase().replace(/[^a-z0-9._-]+/g, "-") || "model"
    if (!usedIds.has(slug)) {
      usedIds.add(slug)
      return slug
    }
    let seq = 2
    while (usedIds.has(`${slug}-${seq}`)) seq++
    const id = `${slug}-${seq}`
    usedIds.add(id)
    return id
  }

  /* the vram budget for fit presentation comes from the real hardware, not a hand-written note */
  let vramTotalGiB = probeGpuVramTotalGiB() ?? 16

  const matchFleet = (radPath: string): FleetYamlEntry | undefined =>
    fleetByPath.get(radPath) ?? fleetByBase.get(basename(radPath))

  const matchBench = (names: string[]): { score?: string; decodeRange?: string; coldTtft?: string } => {
    for (const n of names) {
      const hit = byLabel.get(n)
      if (hit) return hit
    }
    /* fall back to any scorecard entry whose label mentions the family token */
    for (const n of names) {
      for (const s of scorecard) {
        if (s.label.includes(n)) return s
      }
    }
    return {}
  }

  const seenRadPaths = new Set<string>()
  const pushPreset = (input: {
    radPath: string
    yamlPath?: string
    sourceType: "preset" | "rad"
    yamlCtx?: number
    yamlKv?: string
    yamlPlacement?: string
  }) => {
    if (!input.radPath || seenRadPaths.has(input.radPath)) return
    seenRadPaths.add(input.radPath)
    const fleetMatch = matchFleet(input.radPath)
    let sizeGiB: number | null = null
    try {
      if (existsSync(input.radPath)) sizeGiB = statSync(input.radPath).size / 1024 ** 3
    } catch {
      // unmounted or inaccessible — the note says so instead of pretending
    }
    const base = basename(input.radPath, ".rad")
    const familyTokens = [base.replace(/^(qwen|gemma|inkling|ling|lfm|glm|deepseek|ernie).*/i, "$1").toLowerCase()]
    const bench = matchBench([
      `radiance-${canonicalFleetShortId(fleetMatch ?? { aliases: [], id: base } as FleetYamlEntry)}-tuned`,
      `radiance-${canonicalFleetShortId(fleetMatch ?? { aliases: [], id: base } as FleetYamlEntry)}`,
      ...familyTokens.map((t) => `radiance-${t}`),
    ])
    const drive = describeDriveLabel(input.radPath)
    const id = claimId(
      fleetMatch ? canonicalFleetShortId(fleetMatch) : base.replace(/-highctx$/, ""),
    )
    const friendlyName = fleetMatch?.displayName || humanizeModelTitle(base)
    const ctx = fleetMatch?.ctx ?? input.yamlCtx ?? 65536
    const kv = fleetMatch?.kv ?? input.yamlKv ?? "i8"
    /* the fleet parser defaults placement to "auto" when the key is absent, so an
     * unconfigured fleet entry must not shadow the preset yaml's real placement */
    const placement = (fleetMatch && fleetMatch.placement !== "auto" ? fleetMatch.placement : undefined)
      ?? input.yamlPlacement ?? fleetMatch?.placement ?? "auto"
    const presentation = buildPresetPresentation({
      sizeGiB,
      ctx,
      kv,
      placement,
      vramTotalGiB,
      benchDecode: bench.decodeRange,
      benchScore: bench.score,
      inFleet: Boolean(fleetMatch),
      role: fleetMatch?.role ?? "",
      drive,
    })
    presets.push({
      id,
      friendlyName,
      label: friendlyName.endsWith(")")
        ? `${friendlyName} · ${presentation.badge}`
        : `${friendlyName} (${presentation.badge})`,
      badge: presentation.badge,
      tagline: presentation.tagline,
      vramNote: presentation.vramNote,
      sourceType: input.sourceType,
      yamlPath: input.yamlPath,
      radPath: input.radPath,
      modelId: fleetMatch?.id || base,
      sizeGiB,
      ctx,
      kv,
      placement,
      summary: presentation.summary,
      benchScore: bench.score,
      benchDecode: bench.decodeRange,
      benchColdTtft: bench.coldTtft,
      fleetId: fleetMatch?.id,
      fleetAliases: fleetMatch?.aliases,
      fleetPriority: fleetMatch?.priority ?? 0,
      inFleet: Boolean(fleetMatch),
      driveLabel: drive,
    })
  }

  /* every preset yaml in the deploy directory appears — adding one needs no code change */
  try {
    if (existsSync(PATHS.deployDir)) {
      for (const f of readdirSync(PATHS.deployDir).filter((f) => f.endsWith(".yaml") && f !== "fleet.yaml").sort()) {
        const parsed = parseSimplePresetYaml(join(PATHS.deployDir, f))
        if (!parsed.radPath) continue
        pushPreset({
          radPath: parsed.radPath,
          yamlPath: join(PATHS.deployDir, f),
          sourceType: "preset",
          yamlCtx: parsed.ctx,
          yamlKv: parsed.kv,
          yamlPlacement: parsed.placement,
        })
      }
    }
  } catch {
    // deploy dir unreadable — scanned .rad files below still surface
  }

  /* fleet entries whose rad never had a preset yaml still appear (autotune-only models) */
  for (const e of fleetEntries) {
    if (e.radPath) pushPreset({ radPath: e.radPath, sourceType: "rad" })
  }

  /* loose .rad files on any drive, fleet or not */
  const scannedRadPaths = scanLocalRadFiles(
    fleetEntries.map((e) => dirname(e.radPath)).filter(Boolean),
    3,
  )
  for (const full of scannedRadPaths) {
    pushPreset({ radPath: full, sourceType: "rad" })
  }

  /* most useful first: the user's own priority ordering, then measured quality, then size */
  const scoreNum = (v?: string): number => {
    const n = Number.parseFloat(v ?? "")
    return Number.isFinite(n) ? n : -1
  }
  presets.sort((a, b) =>
    (b.fleetPriority ?? 0) - (a.fleetPriority ?? 0)
    || scoreNum(b.benchScore) - scoreNum(a.benchScore)
    || (a.sizeGiB ?? 999) - (b.sizeGiB ?? 999),
  )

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
      let requiresCalib = false
      let requiresImatrix = false
      const setFlags = new Set<string>()
      try {
        const raw = readFileSync(full, "utf8")
        const lines = raw.split("\n")
        const commentSummaries = lines
          .map((l) => l.trim())
          .filter((l) => l.startsWith("#") && l.length > 2)
        if (commentSummaries[0]) summary = commentSummaries[0].replace(/^#\s*/, "").slice(0, 72)

        requiresCalib = /\$CALIB|\$\{CALIB\}|\bcalib=/.test(raw)
        requiresImatrix = /--imatrix|\biq1_s\b|\biq2_xxs\b/.test(raw)

        for (const l of lines) {
          const t = l.trim()
          if (!t.startsWith("#")) continue
          const matches = t.matchAll(/--set\s+([a-zA-Z0-9_.-]+=[^\s\\#]+)/g)
          for (const m of matches) {
            if (m[1]) setFlags.add(m[1])
          }
        }
      } catch {
        // ignore
      }
      out.push({
        name: f,
        path: full,
        summary,
        requiresCalib,
        requiresImatrix,
        requiredSetFlags: Array.from(setFlags),
      })
    }
  } catch {
    // ignore
  }
  return out
}

const SUPPORTED_HF_ARCHS = new Set([
  "gemma4",
  "gemma3",
  "qwen35",
  "qwen35moe",
  "qwen4moe",
  "qwen4exp",
  "qwen3vl",
  "lfm3",
  "lfm2",
  "spark25",
  "museglimmer",
  "glm5next",
  "deepseek41",
  "ernie55",
  "gptoss",
  "bailinghybrid",
  "nemotronh",
  "flint",
  "inkling2",
  "llama",
  "minicpm",
  "hyv3",
  "hyv4flash",
  "raon1mini",
  "qwen3",
  "modernbert",
  "nomicbert",
  "unlimitedocr",
  "qwen3asr",
])

function skipGgufValue(buf: Buffer, offset: number, vtype: number, depth = 0): number {
  if (offset < 0 || offset > buf.length || depth > 4) return -1
  switch (vtype) {
    case 0:
    case 1:
    case 7:
      return offset + 1 <= buf.length ? offset + 1 : -1
    case 2:
    case 3:
      return offset + 2 <= buf.length ? offset + 2 : -1
    case 4:
    case 5:
    case 6:
      return offset + 4 <= buf.length ? offset + 4 : -1
    case 10:
    case 11:
    case 12:
      return offset + 8 <= buf.length ? offset + 8 : -1
    case 8: {
      if (offset + 8 > buf.length) return -1
      const len = Number(buf.readBigUInt64LE(offset))
      if (!Number.isFinite(len) || len < 0 || offset + 8 + len > buf.length) return -1
      return offset + 8 + len
    }
    case 9: {
      if (offset + 12 > buf.length) return -1
      const elemType = buf.readUInt32LE(offset)
      const count = Number(buf.readBigUInt64LE(offset + 4))
      if (!Number.isFinite(count) || count < 0 || count > 100000) return -1
      let pos = offset + 12
      for (let i = 0; i < count; i++) {
        pos = skipGgufValue(buf, pos, elemType, depth + 1)
        if (pos < 0) return -1
      }
      return pos
    }
    default:
      return -1
  }
}

export function readGgufHeaderMeta(filePath: string): { arch: string; fileType: number } | null {
  let fd: number | null = null
  try {
    fd = openSync(filePath, "r")
    const buf = Buffer.allocUnsafe(65536)
    const bytesRead = readSync(fd, buf, 0, buf.length, 0)
    if (bytesRead < 24) return null
    const view = buf.subarray(0, bytesRead)
    if (view.toString("ascii", 0, 4) !== "GGUF") return null
    const version = view.readUInt32LE(4)
    if (version < 2 || version > 10) return null
    const kvCount = Number(view.readBigUInt64LE(16))
    let pos = 24
    let arch = ""
    let fileType = -1
    const maxWalk = Math.min(kvCount, 256)
    for (let i = 0; i < maxWalk; i++) {
      if (pos + 8 > view.length) break
      const keyLen = Number(view.readBigUInt64LE(pos))
      pos += 8
      if (!Number.isFinite(keyLen) || keyLen < 0 || pos + keyLen + 4 > view.length) break
      const key = view.toString("utf8", pos, pos + keyLen)
      pos += keyLen
      const vtype = view.readUInt32LE(pos)
      pos += 4

      if (key === "general.architecture" && vtype === 8) {
        if (pos + 8 > view.length) break
        const slen = Number(view.readBigUInt64LE(pos))
        if (pos + 8 + slen <= view.length) {
          arch = view.toString("utf8", pos + 8, pos + 8 + slen)
        }
      } else if (key === "general.file_type" && (vtype === 4 || vtype === 5)) {
        if (pos + 4 <= view.length) {
          fileType = view.readUInt32LE(pos)
        }
      }

      if (arch && fileType >= 0) break
      pos = skipGgufValue(view, pos, vtype, 0)
      if (pos < 0) break
    }
    if (!arch && fileType < 0) return null
    return { arch, fileType }
  } catch {
    return null
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd)
      } catch {
        // ignore
      }
    }
  }
}

function isRecipeAvailableNow(r: RecipeItem): boolean {
  if (r.requiresCalib && !process.env.CALIB?.trim()) return false
  if (r.requiresImatrix) return false
  return true
}

function suggestRecipeForName(name: string, kind: "hf" | "gguf", recipes: RecipeItem[]): { recipe: string; compatNote: string } {
  const low = name.toLowerCase()
  const has = (needle: string) =>
    recipes.find((r) => isRecipeAvailableNow(r) && r.name.toLowerCase().includes(needle))?.name ?? ""
  if (kind === "gguf") {
    if (low.includes("hy-memory") || low.includes("hy_memory")) {
      return {
        recipe: has("hy-memory-30b-a3b-gguf-q4k-to-w4.recipe") || "(pack-as-is)",
        compatNote: "GGUF Hy-Memory matches hy-memory Q4K-to-W4 recipe.",
      }
    }
    if (low.includes("ling-3.0-tiny") || low.includes("ling3")) {
      return {
        recipe: has("ling-3.0-tiny-bf16-gguf.recipe") || "(pack-as-is)",
        compatNote: "GGUF Ling-3.0 matches ling-3.0-tiny recipe.",
      }
    }
    if (low.includes("qwen4")) {
      return {
        recipe: "(pack-as-is)",
        compatNote: "Qwen4 GGUF repack requires non-tiled ssm_out Q4_K_M/Q8_0 weights; pre-flight checks exact support.",
      }
    }
    return {
      recipe: "(pack-as-is)",
      compatNote: "GGUF format check: only select architectures can convert directly to .rad.",
    }
  }
  if (low.includes("gemma-4-e4b") || low.includes("gemma4-e4b")) {
    return { recipe: has("gemma4-e4b-bf16-w4a8.recipe") || "(pack-as-is)", compatNote: "HF BF16 Gemma-4 E4B matches stock gemma4-e4b W4A8 recipe." }
  }
  if (low.includes("spark-x2.6") || low.includes("spark2")) {
    const rec = has("spark-x26-4b-iq8r.recipe") || "(pack-as-is)"
    return {
      recipe: rec,
      compatNote:
        rec === "(pack-as-is)"
          ? "HF Spark X2.6 packs cleanly as BF16 (.rad) without requiring calibration data ($CALIB)."
          : "HF Spark X2.6 matches spark-x26-4b-iq8r.recipe.",
    }
  }
  if (low.includes("lfm3") || low.includes("lfm-3")) {
    return { recipe: has("lfm3-1.7b-iq8r.recipe") || "(pack-as-is)", compatNote: "HF LFM3-1.7B converts cleanly to .rad." }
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
  const seenPaths = new Set<string>()
  const seenInodes = new Set<string>()
  const seenContent = new Set<string>()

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
    if (hasConfig && hasSafetensors) {
      let canonical = dir
      try {
        canonical = realpathSync(dir)
      } catch {
        // ignore
      }
      if (seenPaths.has(canonical)) return
      seenPaths.add(canonical)

      let modelType = "hf"
      let torchDtype = ""
      let quantMethod = ""
      try {
        const cfg = JSON.parse(readFileSync(join(dir, "config.json"), "utf8")) as {
          model_type?: string
          torch_dtype?: string
          dtype?: string
          quantization_config?: { quant_method?: string }
        }
        if (cfg.model_type) modelType = cfg.model_type
        const rawDtype = cfg.torch_dtype ?? cfg.dtype
        if (typeof rawDtype === "string") torchDtype = rawDtype.toLowerCase()
        if (typeof cfg.quantization_config?.quant_method === "string") {
          quantMethod = cfg.quantization_config.quant_method.toLowerCase()
        }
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
      const contentKey = `hf|${name}|${sizeBytes}`
      if (seenContent.has(contentKey)) return
      seenContent.add(contentKey)

      const archId = modelType.toLowerCase().replace(/[^a-z0-9]/g, "")
      const s = suggestRecipeForName(name, "hf", recipes)
      let compatible = true
      let incompatibleReason = ""
      let suggestedRecipe = s.recipe
      let compatNote = s.compatNote
      let extraQuantFlags: string[] | undefined

      if (quantMethod === "bitsandbytes") {
        compatible = false
        incompatibleReason = "BitsAndBytes 4-bit HF quant is not supported by Radiance (use unquantised BF16 HF weights or a pre-built .rad)."
      } else if (!SUPPORTED_HF_ARCHS.has(archId)) {
        compatible = false
        incompatibleReason = `Architecture '${modelType}' has no Radiance plugin yet.`
      } else if (archId === "lfm3" && torchDtype === "float16") {
        extraQuantFlags =
          suggestedRecipe && suggestedRecipe !== "(pack-as-is)"
            ? [
                "*.conv.weight=cast:dtype=bf16",
                "*.attn_gate.weight=cast:dtype=bf16",
                "*_norm.weight=cast:dtype=bf16",
                "token_embd.weight=cast:dtype=bf16",
              ]
            : ["*.weight=cast:dtype=bf16"]
        compatNote = "HF F16 LFM3 — auto-casts F16 non-quant weights to BF16 for Radiance."
      }

      sources.push({
        id: dir,
        name,
        kind: "hf",
        path: dir,
        sizeBytes,
        modelType,
        suggestedRecipe,
        compatNote: compatible ? compatNote : incompatibleReason,
        compatible,
        incompatibleReason: compatible ? undefined : incompatibleReason,
        extraQuantFlags,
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
        } else if (e.endsWith(".gguf")) {
          const low = e.toLowerCase()
          // Exclude secondary GGUF shards, mmproj towers, LoRAs, and standalone drafter/head artifacts
          if (low.startsWith("mmproj")) continue
          if (/-000(?:0[2-9]|[1-9]\d)-of-\d+\.gguf$/i.test(low)) continue
          if (/(?:^|[-_.])lora(?:[-_.]|$)/i.test(low)) continue
          if (/(?:^|[-_.])(dspark|fastmtp|head)/i.test(low)) continue
          if (low.startsWith("mtp-")) continue
          if (/-mtp\.gguf$/i.test(low) && st.size < 2 * 1024 ** 3) continue

          let canonical = full
          try {
            canonical = realpathSync(full)
          } catch {
            // ignore
          }
          const inodeKey = `${st.dev}:${st.ino}`
          const contentKey = `gguf|${e}|${st.size}`
          if (seenPaths.has(canonical) || seenInodes.has(inodeKey) || seenContent.has(contentKey)) continue
          seenPaths.add(canonical)
          seenInodes.add(inodeKey)
          seenContent.add(contentKey)

          const hdr = readGgufHeaderMeta(full)
          const arch = hdr?.arch ?? "gguf"
          const ftype = hdr?.fileType ?? -1
          const s = suggestRecipeForName(e, "gguf", recipes)
          const supportedGguf =
            arch === "bailinghybrid" ||
            arch === "hyv3" ||
            (arch === "qwen4exp" && ftype === 15)

          const incompatibleReason = hdr
            ? `Radiance cannot convert ${arch} GGUF${ftype >= 0 ? ` (ftype ${ftype})` : ""} — use HF BF16 weights or a pre-built .rad, or run this GGUF in rxinfer/llama.cpp.`
            : "Unreadable or truncated GGUF header (missing general.architecture)."

          sources.push({
            id: full,
            name: e,
            kind: "gguf",
            path: full,
            sizeBytes: st.size,
            modelType: arch,
            suggestedRecipe: s.recipe,
            compatNote: supportedGguf ? s.compatNote : incompatibleReason,
            compatible: supportedGguf,
            incompatibleReason: supportedGguf ? undefined : incompatibleReason,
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

  sources.sort((a, b) => {
    const aOk = a.compatible !== false ? 0 : 1
    const bOk = b.compatible !== false ? 0 : 1
    if (aOk !== bOk) return aOk - bOk
    return a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === "hf" ? -1 : 1
  })
  return sources
}

export function filterMatchingRecipes(
  source: ConvertSource | undefined,
  allRecipes: RecipeItem[],
  includeCalib = false,
): RecipeItem[] {
  const usable = includeCalib ? allRecipes : allRecipes.filter((r) => isRecipeAvailableNow(r))
  if (!source) return usable.slice(0, 8)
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

  const packAsIs = usable.find((r) => r.name === "(pack-as-is)")
  const suggested = usable.find((r) => r.name === source.suggestedRecipe && r.name !== "(pack-as-is)")
  const matches = usable.filter(
    (r) =>
      r.name !== "(pack-as-is)" &&
      r.name !== suggested?.name &&
      tokens.some((tok) => r.name.toLowerCase().includes(tok)),
  )
  const picked: RecipeItem[] = []
  if (suggested) picked.push(suggested)
  picked.push(...matches.slice(0, 8))
  if (packAsIs) picked.push(packAsIs)
  return picked.length > 0 ? picked : usable.slice(0, 10)
}

export function resolveBindHost(mode: BindMode, telemetry: TelemetrySnapshot): string {
  if (mode === "tailnet") return telemetry.tailscaleIp || "0.0.0.0"
  if (mode === "lan") return "0.0.0.0"
  return "127.0.0.1"
}

export function getDisplayHost(mode: BindMode, telemetry: TelemetrySnapshot): string {
  if (mode === "tailnet") {
    return telemetry.tailscaleIp || (telemetry.lanIp !== "127.0.0.1" ? telemetry.lanIp : "127.0.0.1")
  }
  if (mode === "lan") {
    return telemetry.lanIp && telemetry.lanIp !== "127.0.0.1" ? telemetry.lanIp : (telemetry.tailscaleIp || "127.0.0.1")
  }
  return "127.0.0.1"
}

export function formatShortVallumPin(pin: string): string {
  const t = pin.trim()
  if (!t) return "(run 'radcore tunnel status' to initialize)"
  if (t.length <= 44) return t
  const parts = t.split(":")
  const prefix = parts.length >= 3 ? `${parts[0]}:${parts[1]}:${parts[2]!.slice(0, 12)}` : t.slice(0, 22)
  return `${prefix}...${t.slice(-12)} (${t.length} chars)`
}

export function deriveLanSubnet(lanIp: string): string {
  const m = lanIp.trim().match(/^(\d+)\.(\d+)\.(\d+)\.\d+$/)
  if (!m) return "192.168.1.0/24"
  return `${m[1]}.${m[2]}.${m[3]}.0/24`
}

export function canUseNativeFleetForPreset(
  preset: PresetItem | undefined,
  cfg: RadTuiUserConfig,
  extraFlags: readonly string[] = [],
  singleMode = false,
): boolean {
  return Boolean(
    preset?.inFleet &&
      preset.fleetId &&
      !singleMode &&
      !extraFlags.includes("--ctx") &&
      !extraFlags.includes("--kv") &&
      (!cfg.ctxOverride || cfg.ctxOverride === preset.ctx) &&
      (!cfg.kvOverride || cfg.kvOverride === preset.kv) &&
      existsSync(PATHS.fleetYaml),
  )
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
  if (target !== "fleet") {
    if (cfg.ctxOverride && cfg.ctxOverride > 0) {
      args.push("--ctx", String(cfg.ctxOverride))
    }
    if (cfg.kvOverride) {
      args.push("--kv", cfg.kvOverride)
    }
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
  setFlags?: string[]
  quantFlags?: string[]
  planOnly?: boolean
}): string[] {
  const args = [opts.sourcePath, "-o", opts.outputPath, "--max-ctx", String(opts.maxCtx)]
  if (opts.recipePath) {
    args.push("--recipe", opts.recipePath)
  }
  for (const s of opts.setFlags ?? []) {
    if (s.trim()) args.push("--set", s.trim())
  }
  for (const q of opts.quantFlags ?? []) {
    if (q.trim()) args.push("--quant", q.trim())
  }
  if (opts.planOnly) {
    args.push("--plan-only")
  }
  return args
}

export async function runRadConvertPlanCheck(opts: {
  sourcePath: string
  outputPath: string
  recipePath: string
  maxCtx: number
  setFlags?: string[]
  quantFlags?: string[]
}): Promise<{ ok: boolean; estimatedSize: string; summary: string; error: string }> {
  const args = buildConvertArgs({ ...opts, planOnly: true })
  try {
    const { stdout, stderr } = await execFileAsync(PATHS.radConvertBin, args, {
      env: { ...process.env, RADIANCE_HOME: PATHS.radianceHome },
      timeout: 15000,
    })
    const combined = `${stdout}\n${stderr}`
    const sizeMatch = combined.match(/--plan-only:\s+about\s+([^\s]+\s+\S+)\s+would be written/i)
    const planLine = combined.split("\n").find((l) => /\bplan\s+\d+\s+weight/i.test(l))?.trim() ?? ""
    const estimatedSize = sizeMatch?.[1] ?? ""
    const summary = [estimatedSize ? `~${estimatedSize}` : "", planLine.replace(/^I\s+plan\s+/, "")].filter(Boolean).join(" · ") || "plan ok"
    return { ok: true, estimatedSize, summary, error: "" }
  } catch (err) {
    const e = err as { stderr?: string; stdout?: string; message?: string }
    const lines = `${e.stderr ?? ""}\n${e.stdout ?? ""}\n${e.message ?? ""}`
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean)
    const errLine = lines.filter((l) => /^E\s|error|refus|cannot|not set|does not serve|no arch/i.test(l)).slice(-1)[0]
      ?? lines.slice(-1)[0]
      ?? String(err)
    return {
      ok: false,
      estimatedSize: "",
      summary: "",
      error: errLine.replace(/^E\s+/, "").slice(0, 140),
    }
  }
}

export function runRadConvert(
  opts: {
    sourcePath: string
    outputPath: string
    recipePath: string
    maxCtx: number
    setFlags?: string[]
    quantFlags?: string[]
  },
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
    json?: boolean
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
  if (opts.json) {
    args.push("--json")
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

export interface RadInfoStructuralParse {
  formatOk: boolean
  arch: string
  tensorCount: number
  modelName: string
}

/** Parse rad-info stdout into the structural facts conversion verification needs. */
export function parseRadInfoOutput(text: string): RadInfoStructuralParse {
  const archMatch = text.match(/^\s*architecture\s+(\S+)\s*$/m)
  const modelMatch = text.match(/^\s*model\s+(\S+)\s*$/m)
  const dataMatch = text.match(/^\s*data\s+\d+\s+[\d.]+\s*\S*\s+(\d+)\s*$/m)
  return {
    formatOk: /^\s*format\s+RAD2\b/m.test(text),
    arch: archMatch?.[1] ?? "",
    tensorCount: dataMatch ? Number(dataMatch[1]) : 0,
    modelName: modelMatch?.[1] ?? "",
  }
}

export interface RadContainerVerification {
  ok: boolean
  exists: boolean
  sizeBytes: number
  arch: string
  tensorCount: number
  problems: string[]
  summary: string
}

/**
 * Structural verification for a freshly converted .rad container.
 * rad-convert exiting 0 alone proves nothing — the output can be missing,
 * truncated, or structurally broken. This is the check that makes "Finished"
 * honest: file present, plausible size, rad-info parses it as RAD2 with a
 * real architecture and a non-empty tensor plane.
 */
export async function verifyRadContainer(radPath: string): Promise<RadContainerVerification> {
  const problems: string[] = []
  const res: RadContainerVerification = {
    ok: false,
    exists: false,
    sizeBytes: 0,
    arch: "",
    tensorCount: 0,
    problems,
    summary: "",
  }
  if (!existsSync(radPath)) {
    problems.push("output file was not created")
    res.summary = problems[0]!
    return res
  }
  res.exists = true
  try {
    res.sizeBytes = statSync(radPath).size
  } catch {
    problems.push("could not stat output file")
    res.summary = problems[0]!
    return res
  }
  if (res.sizeBytes < 64 * 1024 ** 2) {
    problems.push(`suspiciously small (${(res.sizeBytes / 1024 ** 2).toFixed(1)} MiB — real containers are hundreds of MiB or more)`)
  }

  let parsed: RadInfoStructuralParse | null = null
  try {
    const { stdout } = await execFileAsync(PATHS.radInfoBin, [radPath], {
      env: { ...process.env, RADIANCE_HOME: PATHS.radianceHome },
      timeout: 20000,
    })
    parsed = parseRadInfoOutput(stdout)
  } catch (err) {
    problems.push(`rad-info could not read it: ${String(err).slice(0, 120)}`)
  }
  if (parsed) {
    res.arch = parsed.arch
    res.tensorCount = parsed.tensorCount
    if (!parsed.formatOk) problems.push("not a valid RAD2 container")
    if (!parsed.arch) problems.push("no architecture metadata")
    if (parsed.tensorCount <= 0) problems.push("tensor plane is empty")
  }

  res.ok = res.exists && problems.length === 0
  res.summary = res.ok
    ? `${(res.sizeBytes / 1024 ** 3).toFixed(1)} GiB · ${res.arch} · ${res.tensorCount} tensors`
    : problems.join("; ")
  return res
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
  onDone: (stats: { ttftMs: number; totalMs: number; tokens: number; reasoningTokens: number; tokPerSec: number }) => void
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
  let usageReasoningTokens = 0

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
            usage?: { completion_tokens?: number; completion_tokens_details?: { reasoning_tokens?: number } }
            choices?: Array<{ delta?: { content?: string } }>
          }
          if (parsed.usage?.completion_tokens) {
            usageCompletionTokens = parsed.usage.completion_tokens
          }
          if (parsed.usage?.completion_tokens_details?.reasoning_tokens) {
            usageReasoningTokens = parsed.usage.completion_tokens_details.reasoning_tokens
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
      reasoningTokens: usageReasoningTokens,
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
  let useHttpsTailnetAsPrimary = false

  if (tel.serverRunning || tel.healthOk) {
    if (tel.serverHost === "127.0.0.1" && !httpsTailnetUrl) {
      host = "127.0.0.1"
      isRemoteReachable = false
      bindWarning =
        "Bound to 127.0.0.1 (localhost only) — expose via LAN (--lan), Tailscale (--tailnet), or 'radtui https enable'."
    } else if (tel.serverHost === "127.0.0.1" && httpsTailnetUrl) {
      host = tel.tailscaleDnsName || tel.tailscaleIp || "127.0.0.1"
      isRemoteReachable = true
      useHttpsTailnetAsPrimary = true
      bindWarning = ""
    } else if (tel.serverHost === "0.0.0.0" || tel.serverHost === "::") {
      if (cfg.bindMode === "lan") {
        host = tel.lanIp && tel.lanIp !== "127.0.0.1" ? tel.lanIp : (tel.tailscaleIp || "127.0.0.1")
        isRemoteReachable = host !== "127.0.0.1"
      } else if (cfg.bindMode === "tailnet") {
        host = tel.tailscaleIp || (tel.lanIp && tel.lanIp !== "127.0.0.1" ? tel.lanIp : "127.0.0.1")
        isRemoteReachable = host !== "127.0.0.1"
      } else {
        host = httpsTailnetUrl ? (tel.tailscaleDnsName || tel.tailscaleIp || "127.0.0.1") : "127.0.0.1"
        isRemoteReachable = Boolean(httpsTailnetUrl)
        useHttpsTailnetAsPrimary = Boolean(httpsTailnetUrl)
      }
    } else {
      host = tel.serverHost
      isRemoteReachable = host !== "127.0.0.1"
    }
  } else {
    host = getDisplayHost(cfg.bindMode, tel)
    isRemoteReachable = false
    bindWarning =
      "Server is stopped — pick a model or run 'radtui start qwen38 --lan'."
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

  const openAiBaseUrl = useHttpsTailnetAsPrimary && httpsTailnetBaseUrl ? httpsTailnetBaseUrl : `http://${host}:${port}/v1`
  const anthropicBaseUrl = useHttpsTailnetAsPrimary && httpsTailnetUrl ? httpsTailnetUrl : `http://${host}:${port}`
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
  const remoteBase = info.openAiBaseUrl
  const modeLabel = cfg.bindMode === "lan" ? "LAN" : "Tailnet"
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
    `  - name: Radiance RX 9060 XT (${modeLabel})`,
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

  const info = buildEndpointInfo(cfg, tel)
  let remoteProbeOk = true
  let remoteProbeErr = ""
  if (info.isRemoteReachable && info.host !== probeHost && !info.openAiBaseUrl.startsWith("https://")) {
    try {
      const rResp = await fetch(`http://${info.host}:${info.port}/v1/models`, {
        headers: authHeaders,
        signal: AbortSignal.timeout(2500),
      })
      if (!rResp.ok) {
        remoteProbeOk = false
        remoteProbeErr = `${info.host}:${info.port}/v1/models returned HTTP ${rResp.status}`
      }
    } catch (err) {
      remoteProbeOk = false
      remoteProbeErr = `Cannot reach http://${info.host}:${info.port}/v1/models (${String(err)})`
    }
  }

  return {
    ok: healthOk && modelsOk && !streamErr && remoteProbeOk,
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
    error: [streamErr, remoteProbeErr].filter(Boolean).join("; "),
  }
}

export interface DoctorCheck {
  id: string
  category: string
  status: "pass" | "warn" | "fail"
  summary: string
  fixHint?: string
}

export interface FleetConfigHealth {
  missingIds: string[]
  deadPrefixEntries: number
  hardcodedMounts: number
  entryCount: number
}

/** Pure fleet.yaml health analysis — separated from IO so it is unit-testable. */
/**
 * Closed-loop calibration: autotune predicts how many KV tokens the server will
 * provision (ctx x seqs at apply time, written into fleet metadata); the running
 * server measures reality. Persistent large drift means the estimator's memory
 * model is miscalibrated for this architecture — plans either starve (measured
 * far below prediction) or waste (far above). Small positive drift is normal:
 * the server rounds provisioning up to whole cache blocks.
 */
export function assessKvDrift(
  measuredTokens: number,
  predictedTokens: number,
): { severity: "ok" | "drift" | "unknown"; ratio: number; message: string } {
  if (!measuredTokens || !predictedTokens || predictedTokens <= 0) {
    return { severity: "unknown", ratio: 0, message: "" }
  }
  const ratio = measuredTokens / predictedTokens
  const pct = Math.round((ratio - 1) * 100)
  const dir = pct >= 0 ? `+${pct}` : `${pct}`
  if (ratio < 0.75) {
    return {
      severity: "drift",
      ratio,
      message: `measured KV backing is ${dir}% vs autotune's prediction — the estimator overestimates this arch; hand-tuned plans may starve`,
    }
  }
  if (ratio > 1.35) {
    return {
      severity: "drift",
      ratio,
      message: `measured KV backing is ${dir}% vs autotune's prediction — the estimator underestimates this arch; tuned plans leave capacity unused`,
    }
  }
  return {
    severity: "ok",
    ratio,
    message: `measured KV backing within calibration (${dir}% vs prediction)`,
  }
}

export function analyzeFleetConfigHealth(
  fleetRaw: string,
  entries: Pick<FleetYamlEntry, "id" | "radPath">[],
  fileExists: (p: string) => boolean,
): FleetConfigHealth {
  const missingIds = entries.filter((e) => e.radPath && !fileExists(e.radPath)).map((e) => e.id)
  const saveCount = (fleetRaw.match(/prefix-cache-save/g) ?? []).length
  const mibCount = (fleetRaw.match(/prefix-cache-mib/g) ?? []).length
  return {
    missingIds,
    deadPrefixEntries: Math.max(0, saveCount - mibCount),
    hardcodedMounts: (fleetRaw.match(/^\s+model: \/mnt\//gm) ?? []).length,
    entryCount: entries.length,
  }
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

  // 3b. Fleet config health — the failure modes that actually broke production:
  // model files that don't exist (unmounted drive → cryptic death 30s into start),
  // prefix-cache-save without prefix-cache-mib (server itself warns it saves nothing),
  // and hardcoded /mnt paths that break when the drive mounts elsewhere.
  {
    let fleetRaw = ""
    try {
      fleetRaw = existsSync(PATHS.fleetYaml) ? readFileSync(PATHS.fleetYaml, "utf8") : ""
    } catch {
      // ignore
    }
    const fleetEntries = parseFleetYamlModels(PATHS.fleetYaml)
    if (!fleetRaw || fleetEntries.length === 0) {
      checks.push({
        id: "fleet-config",
        category: "Fleet Config",
        status: "warn",
        summary: fleetRaw ? "fleet.yaml present but no parseable model entries" : "no fleet.yaml — hot-swap fleet mode unavailable",
        fixHint: `Check ${PATHS.fleetYaml}`,
      })
    } else {
      const health = analyzeFleetConfigHealth(fleetRaw, fleetEntries, existsSync)
      const problems: string[] = []
      if (health.missingIds.length > 0) problems.push(`${health.missingIds.length}/${health.entryCount} model files missing (${health.missingIds.join(", ")})`)
      if (health.deadPrefixEntries > 0) problems.push(`${health.deadPrefixEntries} entr${health.deadPrefixEntries === 1 ? "y" : "ies"} with prefix-cache-save but no prefix-cache-mib — saves nothing`)
      if (health.hardcodedMounts > 0) problems.push(`${health.hardcodedMounts} hardcoded /mnt path${health.hardcodedMounts === 1 ? "" : "s"}`)
      checks.push({
        id: "fleet-config",
        category: "Fleet Config",
        status: health.missingIds.length > 0 ? "fail" : problems.length > 0 ? "warn" : "pass",
        summary: problems.length > 0
          ? problems.join(" · ")
          : `${health.entryCount} fleet entries, all model files present`,
        fixHint: health.missingIds.length > 0
          ? "Mount the model drive or fix the paths — radiance --check does NOT verify model files exist, so the server dies cryptically ~30s into startup otherwise."
          : health.deadPrefixEntries > 0
            ? "Add prefix-cache-mib: <size> next to prefix-cache-save, or drop the dead key (autotune emits this — see Phase 2 fix)."
            : health.hardcodedMounts > 0
              ? "Prefer ${RADIANCE_RAD_DIR} over absolute /mnt paths — they break when the drive mounts elsewhere or not at all."
              : undefined,
      })
    }
  }

  // 3c. KV cache backing — the exact starvation that made long prompts OOM while
  // the server reported healthy. Only assessable against a live server.
  {
    if (tel.serverRunning && tel.liveStats && tel.liveStats.kvTokensTotal > 0) {
      const cap = assessKvCapacity(tel.liveStats, tel.loadedMaxCtx)
      checks.push({
        id: "kv-capacity",
        category: "KV Cache Headroom",
        status: cap.severity === "starved" ? "fail" : cap.severity === "tight" ? "warn" : "pass",
        summary: cap.message || "KV capacity unknown",
        fixHint:
          cap.severity === "starved"
            ? "Long prompts will hard-fail OOM at request time. Shrink KV footprint (kv-cache-dtype i4r, vision-tower-placement: ram), free VRAM, or lower max-model-len — then restart."
            : cap.severity === "tight"
              ? "Concurrent full-length sessions will OOM. Consider i4r KV dtype or fewer max-num-seqs."
              : undefined,
      })
    } else if (tel.serverRunning) {
      checks.push({
        id: "kv-capacity",
        category: "KV Cache Headroom",
        status: "warn",
        summary: "server running but KV capacity stats unavailable — cannot verify backing",
        fixHint: "Check /stats on the server; older radiance builds may not expose kv_tokens_total.",
      })
    } else {
      checks.push({
        id: "kv-capacity",
        category: "KV Cache Headroom",
        status: "pass",
        summary: "server not running — backing is assessed live in the Models tab when serving",
      })
    }
  }

  // 3d. Autotune calibration drift — closes the loop on the estimator. Compares the
  // prediction autotune recorded in fleet metadata at apply time against what the
  // running server actually provisioned. Large persistent drift means the memory
  // model is miscalibrated for the loaded architecture.
  {
    const entries = parseFleetYamlModels(PATHS.fleetYaml)
    const loaded = tel.loadedModelId
    const entry = entries.find((e) => e.id === loaded || e.aliases.includes(loaded))
    if (tel.serverRunning && entry && entry.autotuneKvTokens > 0 && tel.liveStats && tel.liveStats.kvTokensTotal > 0) {
      const drift = assessKvDrift(tel.liveStats.kvTokensTotal, entry.autotuneKvTokens)
      checks.push({
        id: "kv-calibration",
        category: "Autotune Calibration",
        status: drift.severity === "drift" ? "warn" : "pass",
        summary: `${entry.id}: ${drift.message}`,
        fixHint:
          drift.severity === "drift"
            ? "Report the measured/predicted pair — it recalibrates kv_pool_mib for this architecture. The prediction lives in fleet.yaml metadata (autotune-kv-tokens)."
            : undefined,
      })
    } else if (tel.serverRunning && entry && entry.autotuneKvTokens === 0) {
      checks.push({
        id: "kv-calibration",
        category: "Autotune Calibration",
        status: "pass",
        summary: `${entry.id}: no autotune prediction recorded — re-run rad-autotune --apply to enable drift tracking`,
      })
    }
  }

  // 3b. Exposure posture: a non-loopback bind without an API password is an open endpoint.
  // Warn rather than fail — keyless LAN is a legitimate deliberate choice for a trusted
  // network, but it must never be invisible.
  {
    const exposed = tel.serverRunning && tel.serverHost && tel.serverHost !== "127.0.0.1" && tel.serverHost !== "::1" && tel.serverHost !== "localhost"
    const keyed = Boolean(cfg.apiKey || process.env.RADIANCE_API_KEY)
    checks.push({
      id: "bind-auth",
      category: "Endpoint Exposure",
      status: !tel.serverRunning ? "pass" : !exposed ? "pass" : keyed ? "pass" : "warn",
      summary: !tel.serverRunning
        ? "server not running — no endpoint exposed"
        : !exposed
          ? `bound to ${tel.serverHost || "loopback"} — not network-reachable`
          : keyed
            ? `bound to ${tel.serverHost} with an API password set`
            : `bound to ${tel.serverHost} with NO API password — anyone who can reach it can use the GPU and read/inject conversations`,
      fixHint:
        exposed && !keyed
          ? "Set a password: press k in the Share tab (or RADIANCE_API_KEY) and restart — clients then need the key. Deliberate keyless LAN use is fine on a trusted network; just know it is open."
          : undefined,
    })
  }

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
  const subnet = deriveLanSubnet(tel.lanIp)
  const fwHint =
    cfg.bindMode === "lan"
      ? `If remote PC times out on port ${cfg.port}, run: sudo ufw allow from ${subnet} to any port ${cfg.port} proto tcp`
      : `If remote clients time out on port ${cfg.port}, run: sudo ufw allow in on tailscale0 to any port ${cfg.port} proto tcp`
  checks.push({
    id: "network-tailscale",
    category: "LAN & Tailscale Firewall",
    status: tel.tailscaleOnline && !ufwWarn ? "pass" : "warn",
    summary: `LAN ${tel.lanIp} · ${tel.tailscaleOnline ? `Tailscale online (${tel.tailscaleHost} · ${tel.tailscaleIp}, ${tel.tailscalePeers.filter((p) => p.online).length} peers online)` : "Tailscale offline"} · ${ufwNote}`,
    fixHint:
      !tel.tailscaleOnline && cfg.bindMode === "tailnet"
        ? "Run 'tailscale up' to connect your second workstation (or switch to Home LAN)."
        : ufwWarn
          ? fwHint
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

  // 9. Vallum PQC (native in radcore via vallum-protocol + vallum-tokio)
  const radcoreBin = findRadcoreBin()
  const vallumReady = Boolean(radcoreBin) || tel.vallumAvailable
  checks.push({
    id: "vallum",
    category: "Vallum PQC Tunnel",
    status: vallumReady ? "pass" : "warn",
    summary: radcoreBin
      ? `Native radcore PQC tunnel ready (${tel.tunnelSuite || "0x0007 PostLatticeDecaf448Dual"}, ${tel.tunnelRunning ? `running on ${tel.tunnelListenAddr}` : "standby"}, ${tel.tunnelAuthorizedPeers ?? 0} peer(s))`
      : tel.vallumAvailable
        ? "vallum-demo installed and ready"
        : "radcore binary not found — build radcore for native Vallum 0x0007 tunnel",
    fixHint: vallumReady
      ? undefined
      : `Build radcore: cargo build --release --manifest-path ${PATHS.appRoot}/radcore/Cargo.toml`,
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
