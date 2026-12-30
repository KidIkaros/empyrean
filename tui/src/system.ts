import { type ChildProcess, execFile, spawn } from "node:child_process"
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readlinkSync, readSync, realpathSync, statSync } from "node:fs"
import { createConnection } from "node:net"
import { homedir } from "node:os"
import { basename, dirname, join } from "node:path"
import { promisify } from "node:util"
import {
  type BindMode,
  discoverModelRoots,
  PATHS,
  type RadTuiUserConfig,
  resolveRadianceApiKey,
  type VallumSettings,
} from "./config.ts"
import { checkHfCli } from "./hf.ts"
import { probeGpu } from "./init/probe.ts"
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
 * Empyrean sizes weights first and gives the elastic KV cache whatever VRAM is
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
  pinned: boolean
}

export interface FleetSnapshot {
  version: string
  uptimeS: number
  models: FleetModelInfo[]
}

export interface MemorySnapshot {
  configured: boolean
  reachable: boolean
  stale: boolean
  url: string
  entries: number
  messages: number
  summaries: number
  namespaces: string[]
  augments: number
  archives: number
  compactorErrors: number
  compactorErrorLast: string
}

export function parseMemoryStatus(raw: unknown): MemorySnapshot | null {
  if (!raw || typeof raw !== "object") return null
  const obj = raw as Record<string, unknown>
  const ops = (obj.operations && typeof obj.operations === "object" ? obj.operations : {}) as Record<string, unknown>
  /* compactor_errors is the sidecar's own ring of compaction failures — the silent mode where
   * archiving works but compression never lands: it only surfaces here, so the snapshot carries
   * it rather than letting the archive grow unbounded behind a healthy-looking augment count. */
  const compactorErrors = Array.isArray(obj.compactor_errors) ? obj.compactor_errors.filter((e): e is string => typeof e === "string") : []
  return {
    configured: obj.configured === true,
    reachable: obj.reachable === true,
    stale: obj.stale === true,
    url: typeof obj.url === "string" ? obj.url : "",
    entries: typeof obj.entries === "number" ? obj.entries : 0,
    messages: typeof obj.messages === "number" ? obj.messages : 0,
    summaries: typeof obj.summaries === "number" ? obj.summaries : 0,
    namespaces: Array.isArray(obj.namespaces) ? obj.namespaces.filter((n): n is string => typeof n === "string") : [],
    augments: typeof ops.augments === "number" ? ops.augments : 0,
    archives: typeof ops.archives === "number" ? ops.archives : 0,
    compactorErrors: compactorErrors.length,
    compactorErrorLast: compactorErrors.length ? compactorErrors[compactorErrors.length - 1]! : "",
  }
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
  /** canonical + alias entries exactly as /v1/models reports them — the endpoint-driven
   * discovery surface: what the connected endpoint serves, independent of the local catalog */
  apiModels: Array<{ id: string; maxModelLen: number; parent: string; state: string }>
  loadedModelId: string
  loadedMaxCtx: number
  loadSeconds: number | null
  liveStats: LiveRadianceStats | null
  fleet: FleetSnapshot | null
  memory: MemorySnapshot | null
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
  tunnelSessionsTotal?: number
  tunnelSessionsActive?: number
  tunnelLastSessionUnix?: number
  tunnelLastAttestedPin?: string
  tunnelMode?: string
  tunnelSuite?: string
  tunnelPublicLine?: string
  tunnelAuthorizedPeers?: number
  tunnelListenAddr?: string
  tunnelTargetAddr?: string
}

export interface RadCopyInfo {
  path: string
  drive: string
  sizeGiB: number | null
  primary: boolean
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
  /** endpoint-discovered row: the connected endpoint serves this model but the local
   * catalog (fleet.yaml + .rad scan) has never heard of it — inference flows through
   * the connection, and local-only operations (tune/convert) do not apply */
  endpointOnly?: boolean
  fleetAliases?: string[]
  fleetPriority?: number
  inFleet?: boolean
  driveLabel?: string
  copies?: RadCopyInfo[]
  copySizeMismatch?: boolean
  experimental?: boolean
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
  } catch {
    return false
  }
  /* a pid file outlives its process and pids get recycled: kill(pid, 0) alone would treat
   * systemd-journald as the serving fleet. the process must BE empyrean — the real binary,
   * not a cmdline substring (the repo path itself contains the word). */
  try {
    /* a binary rebuilt underneath a running server reads as "empyrean (deleted)" — still
     * empyrean; an exact match here once hid a live server and duplicated the port */
    const exe = readlinkSync(`/proc/${pid}/exe`).replace(/ \(deleted\)$/, "")
    /* "radiance" alongside "empyrean": the fork's rebrand renames the engine binary, and a
     * server started from a build either side of that rename is equally the serving fleet. */
    const base = basename(exe)
    return base === "radiance" || base === "empyrean"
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
      pinned: m.pinned === true,
    })
  }
  return {
    version: typeof r.version === "string" ? r.version : "",
    uptimeS: typeof r.uptime_s === "number" ? r.uptime_s : 0,
    models,
  }
}

export interface FleetTransition {
  modelId: string
  kind: "ready" | "unloaded" | "failed"
  from: string
  to: string
}

/** Facts-only fleet lifecycle detection: which models changed serving state between
 * two telemetry snapshots. Never infers cause — an unload surfaces as an unload whether
 * the operator asked for it or an eviction took it; the pairing of events is the story.
 * Silent classes by design: entering loading (an outcome will follow), models vanishing
 * from the catalog (a config edit, not a lifecycle event), and everything-goes-cold at
 * a server restart (uptime regression), which is noise rather than N separate events. */
export function diffFleetTransitions(
  prev: FleetSnapshot | null,
  next: FleetSnapshot | null,
): FleetTransition[] {
  if (!prev || !next) return []
  if (next.uptimeS < prev.uptimeS) return []
  const prevStates = new Map(prev.models.map((m) => [m.id, m.state]))
  const transitions: FleetTransition[] = []
  for (const model of next.models) {
    const before = prevStates.get(model.id)
    if (before === undefined || before === model.state) continue
    if (model.state === "resident" && before !== "resident") {
      transitions.push({ modelId: model.id, kind: "ready", from: before, to: model.state })
    } else if (model.state === "cold" && before === "resident") {
      transitions.push({ modelId: model.id, kind: "unloaded", from: before, to: model.state })
    } else if (model.state === "failed" && before !== "failed") {
      transitions.push({ modelId: model.id, kind: "failed", from: before, to: model.state })
    }
  }
  return transitions
}

/** One-line factual rendering for the toast layer: state arrows per model, several
 * joined in one toast when a tick carries several (the eviction pair reads as what it
 * is without any causal inference). Failures shout — a failed model means refused
 * inference, which the operator must never learn about from their client instead. */
export function formatFleetTransitions(transitions: FleetTransition[]): string {
  return transitions
    .map((t) => {
      if (t.kind === "failed") return `${t.modelId} FAILED`
      return `${t.modelId} ${t.from}→${t.to}`
    })
    .join(", ")
}

/** The one telemetry-merge semantics every snapshot landing point shares: detect fleet
 * lifecycle transitions against the outgoing snapshot BEFORE overwriting, then carry the
 * facts into the toast line. Silent eviction was the 2026-12-19 incident — the operator
 * sees every load/unload/failure the moment telemetry knows it, whoever or whatever caused it. */
export function mergeTelemetrySnapshot(
  ctx: { telemetry: TelemetrySnapshot; toast: string; toastAt: number },
  snap: TelemetrySnapshot,
): void {
  const transitions = diffFleetTransitions(ctx.telemetry.fleet, snap.fleet)
  ctx.telemetry = snap
  if (transitions.length > 0) {
    ctx.toast = `fleet: ${formatFleetTransitions(transitions)}`
    ctx.toastAt = Date.now()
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

export async function probePortlessUrl(name = "empyrean"): Promise<string> {
  if (!existsSync(PATHS.portlessBin)) return ""
  try {
    const safeName = name.trim() || "empyrean"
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
  const memory = payload.radiance.memory ? parseMemoryStatus(payload.radiance.memory) : null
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
    apiModels: (payload.radiance.api_models ?? [])
      .filter((m): m is { id: string } & typeof m => typeof m.id === "string")
      .map((m) => ({
        id: m.id,
        maxModelLen: m.max_model_len ?? 0,
        parent: m.parent ?? "",
        state: m.state ?? "",
      })),
    loadedModelId: payload.radiance.loaded_model_id,
    loadedMaxCtx: payload.radiance.loaded_max_ctx,
    loadSeconds: payload.radiance.load_seconds,
    liveStats,
    fleet,
    memory,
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
    tunnelSessionsTotal: payload.tunnel.sessions_total,
    tunnelSessionsActive: payload.tunnel.sessions_active,
    tunnelLastSessionUnix: payload.tunnel.last_session_unix,
    tunnelLastAttestedPin: payload.tunnel.last_attested_pin,
    tunnelMode: payload.tunnel.active_mode,
    tunnelSuite: payload.tunnel.suite,
    tunnelPublicLine: payload.tunnel.public_line,
    tunnelAuthorizedPeers: payload.tunnel.authorized_peer_count,
    tunnelListenAddr: payload.tunnel.listen_addr,
    tunnelTargetAddr: payload.tunnel.target_addr,
  }
}

export interface TelemetryProbeOptions {
  includeApi?: boolean
}

export function telemetryAuthBackoffMs(consecutiveFailures: number): number {
  if (consecutiveFailures <= 1) return 5000
  if (consecutiveFailures === 2) return 15000
  if (consecutiveFailures === 3) return 30000
  return 60000
}

export async function pollTelemetry(
  fallbackPort: number,
  apiKey = "",
  vallumBin = "vallum-demo",
  portlessName = "empyrean",
  opts: TelemetryProbeOptions = {},
): Promise<TelemetrySnapshot> {
  const includeApi = opts.includeApi ?? true
  if (includeApi && !process.env.RADTUI_NO_RADCORE && findRadcoreBin()) {
    const [rcPayload, portlessUrl] = await Promise.all([
      runRadcoreTelemetry(fallbackPort, resolveRadianceApiKey(apiKey)),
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
  let modelsEndpointOk = false
  let apiReady = false
  let loadedModelId = ""
  let loadedMaxCtx = 0
  let loadSeconds: number | null = null
  let liveStats: LiveRadianceStats | null = null
  let fleet: FleetSnapshot | null = null
  let memory: MemorySnapshot | null = null
  let modelsData: Array<{ id?: string; max_model_len?: number; load_seconds?: number; parent?: string }> = []

  const probeHost = getLocalProbeHost(serverHost)
  const headers: Record<string, string> = {}
  const effectiveKey = resolveRadianceApiKey(apiKey)
  if (effectiveKey) headers.Authorization = `Bearer ${effectiveKey}`

  if (includeApi) {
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
  }

  if (includeApi) {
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
          modelsEndpointOk = true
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
  }

  if (includeApi && modelsEndpointOk) {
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

    /* /admin/memory is memoized server-side (15 s) and answers from cache, so this probe costs
     * the fleet essentially nothing even at the debug cadence. */
    memory = null
    try {
      const ctrlM = new AbortController()
      const timerM = setTimeout(() => ctrlM.abort(), 700)
      try {
        const mResp = await fetch(`http://${probeHost}:${serverPort}/admin/memory`, {
          signal: ctrlM.signal,
          headers,
        })
        if (mResp.ok) {
          memory = parseMemoryStatus(await mResp.json())
        }
      } finally {
        clearTimeout(timerM)
      }
    } catch {
      // older engine or unavailable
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
    apiModels: modelsData
      .filter((m): m is typeof m & { id: string } => typeof m.id === "string")
      .map((m) => ({
        id: m.id,
        maxModelLen: m.max_model_len ?? 0,
        parent: m.parent ?? "",
        state: (m as { state?: string }).state ?? "",
      })),
    loadedModelId,
    loadedMaxCtx,
    loadSeconds,
    liveStats,
    fleet,
    memory,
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
  if (fullPath.startsWith(PATHS.benchDir)) return "Bench"
  if (/\/\.local\/share\/radiance\/(fast|hot)\//.test(fullPath)) return "Fast local"
  if (/^\/mnt\/usb-/i.test(fullPath)) return "USB SSD"
  if (fullPath.startsWith("/mnt/")) {
    const seg = fullPath.slice(5).split("/")[0] ?? "external"
    const cleaned = seg
      .replace(/^(ata|sata|nvme)[_-]+/i, "")
      .replace(/[_-]?part\d+.*$/i, "")
      .replace(/_/g, " ")
      .trim()
    if (!cleaned) return "External"
    return cleaned.length > 18 ? `${cleaned.slice(0, 15)}...` : cleaned
  }
  const mediaMatch = fullPath.match(/^\/media\/[^/]+\/([^/]+)/)
  if (mediaMatch?.[1]) return mediaMatch[1]
  return "Local"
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
        if ((ent.isFile() || ent.isSymbolicLink()) && ent.name.endsWith(".rad")) {
          try {
            if (statSync(full).isFile()) found.add(full)
          } catch {
            // a dangling symlink is not a runnable container
          }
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
export function canonicalFleetShortId(entry: Pick<FleetYamlEntry, "aliases" | "id">): string {
  const meaningful = entry.aliases.filter((a) => !GENERIC_ALIAS_ROLES.has(a.toLowerCase()))
  return meaningful[0] ?? entry.aliases[0] ?? entry.id
}

/** The naming law for a fleet model: the operator-authored display_name from fleet.yaml
 * metadata, else the canonical entry id — NEVER a title invented from the container
 * filename. A fleet model's name is curated truth or its control-plane identity; anything
 * in between is a third name for the same model, which is the confusion the law exists to
 * end. (Non-fleet scan artifacts carry no curated name — only they may be humanized.) */
export function fleetDisplayName(entry: FleetYamlEntry): string {
  return entry.displayName || entry.id
}

/** Noise tokens in container filenames that say nothing about the model's identity. */
const FILENAME_NOISE_TOKENS = new Set([
  "iq3r", "iq4r", "iq6r", "iq8r", "i4r", "i6r", "i8", "s", "v2", "v3", "v4", "v5",
  "w4a8", "bf16", "fp16", "f16", "highctx", "ple8", "rad",
])

/** Best-effort human title from a container filename when no display_name exists:
 * keeps family+size+drafter tokens, drops quant/version noise.
 * "qwen3.8-27b-iq3r-s-v4" -> "Qwen 3.8 27B", "gemma4-e4b-w4a8" -> "Gemma 4 E4B" */
export function humanizeModelTitle(slug: string): string {
  /* split on dashes/underscores only: the dot in qwen3.8 or 1.7b is part of the token */
  const tokens = slug.replace(/\.rad$/, "").split(/[-_]+/).filter(Boolean)
  const kept: string[] = []
  for (const t of tokens) {
    const low = t.toLowerCase()
    if (FILENAME_NOISE_TOKENS.has(low)) continue
    if (/^\d+$/.test(t)) continue
    if (low === "df2" || low === "df2i8") {
      kept.push(low === "df2i8" ? "DF2-I8" : "DF2")
      continue
    }
    if (low === "e4b") {
      kept.push("E4B")
      continue
    }
    if (low === "dflash" || low === "dflash2") {
      kept.push(low === "dflash2" ? "DFlash2" : "DFlash")
      continue
    }
    if (low === "moe") {
      kept.push("MoE")
      continue
    }
    if (/^a\d+b$/i.test(t)) {
      kept.push(t.toUpperCase())
      continue
    }
    if (/^\d+(\.\d+)?b$/i.test(t)) {
      kept.push(t.toUpperCase()) // parameter size: 27b -> 27B
      continue
    }
    if (/^[a-z]+[\d.]*$/i.test(t)) {
      if (/^lfm/i.test(t)) kept.push(t.toUpperCase())
      else if (/^minicpm/i.test(t)) kept.push("MiniCPM" + t.slice(7))
      else if (/^qwen/i.test(t)) kept.push("Qwen" + (/\d/.test(t) ? " " + t.replace(/^[a-z]+/i, "") : ""))
      else if (/^gemma/i.test(t)) kept.push("Gemma" + (/\d/.test(t) ? " " + t.replace(/^[a-z]+/i, "") : ""))
      else if (low === "gpt" || low === "oss" || low === "tts" || low === "mtp") kept.push(low.toUpperCase())
      else if (low === "startlux") kept.push("StartLux")
      else kept.push(t.length <= 2 ? t.toUpperCase() : t[0]!.toUpperCase() + t.slice(1))
      continue
    }
    kept.push(t)
  }
  return kept.join(" ") || slug
}

function humanizeRoleLabel(role: string): string {
  return role
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((token) => {
      const low = token.toLowerCase()
      if (low === "moe") return "MoE"
      if (low === "tts" || low === "gpt" || low === "lfm") return low.toUpperCase()
      return token[0]!.toUpperCase() + token.slice(1)
    })
    .join(" ")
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
  experimental?: boolean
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
    ? humanizeRoleLabel(input.role)
    : input.inFleet
      ? "Auto-Switch Ready"
      : input.experimental
        ? "Experimental"
        : input.drive === "Local"
          ? "Local"
          : `Local · ${input.drive}`
  const fitText = fitsVram ? "runs fully in GPU memory" : "uses GPU + system RAM"
  const summary = `${ctxK} context, ${input.kv} KV cache, ${fitText}.${input.benchScore !== undefined ? ` Bench score ${input.benchScore}.` : ""}`
  return { badge, tagline, vramNote, summary }
}

/* Endpoint-driven discovery: hermes and every OpenAI client populate their model
 * picker from whatever /v1/models reports — the operator surface must do no less.
 * Local catalog rows stay authoritative for what they cover; canonical endpoint
 * entries the catalog has never seen become rows of their own, marked endpointOnly,
 * with aliases folded into the summary instead of noise-rows of their own. */
export function mergeEndpointRows(
  presets: PresetItem[],
  apiModels: Array<{ id: string; maxModelLen: number; parent: string; state: string }>,
): PresetItem[] {
  if (!apiModels.length) return presets
  const canonical = apiModels.filter((m) => !m.parent)
  const aliasesOf = (canonId: string) => apiModels.filter((m) => m.parent === canonId).map((m) => m.id)
  const known = new Set<string>()
  for (const p of presets) {
    known.add(p.id)
    known.add(p.modelId)
    if (p.fleetId) known.add(p.fleetId)
    for (const a of p.fleetAliases ?? []) known.add(a)
  }
  const additions: PresetItem[] = []
  for (const m of canonical) {
    if (known.has(m.id)) continue
    const aliases = aliasesOf(m.id)
    additions.push({
      id: m.id,
      friendlyName: m.id,
      label: m.id,
      badge: "endpoint",
      tagline: "served by the connected endpoint",
      vramNote: "",
      sourceType: "rad",
      radPath: "",
      modelId: m.id,
      sizeGiB: null,
      ctx: m.maxModelLen,
      kv: "",
      placement: "",
      summary:
        `This model is served by the endpoint this surface is connected to, but no local ` +
        `catalog entry or .rad container on this machine provides it — inference flows through ` +
        `the connection (mesh tunnel, LAN, or wherever the endpoint lives). Warming happens ` +
        `server-side on first use; local-only operations (autotune, convert) do not apply.` +
        (aliases.length ? ` Aliases: ${aliases.join(", ")}.` : ""),
      endpointOnly: true,
      fleetAliases: aliases,
    })
  }
  return additions.length ? [...presets, ...additions] : presets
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

  type CandidateInput = {
    radPath: string
    yamlPath?: string
    sourceType: "preset" | "rad"
    yamlCtx?: number
    yamlKv?: string
    yamlPlacement?: string
  }
  type RadCandidate = CandidateInput & {
    sizeBytes: number | null
    sizeGiB: number | null
    realPath: string
    drive: string
    experimental: boolean
  }

  const fleetBaseNames = fleetEntries.map((e) => basename(e.radPath, ".rad").toLowerCase())
  const derivedFromFleetBase = (radPath: string): boolean => {
    const base = basename(radPath, ".rad").toLowerCase()
    return fleetBaseNames.some((fleetBase) => base !== fleetBase && base.startsWith(`${fleetBase}-`))
  }

  const candidates: RadCandidate[] = []
  const seenCandidatePaths = new Set<string>()
  const addCandidate = (input: CandidateInput) => {
    if (!input.radPath || seenCandidatePaths.has(input.radPath)) return
    seenCandidatePaths.add(input.radPath)
    let sizeBytes: number | null = null
    let realPath = input.radPath
    try {
      if (existsSync(input.radPath)) {
        sizeBytes = statSync(input.radPath).size
        realPath = realpathSync(input.radPath)
      }
    } catch {
      // unmounted or inaccessible — the note says so instead of pretending
    }
    candidates.push({
      ...input,
      sizeBytes,
      sizeGiB: sizeBytes !== null ? sizeBytes / 1024 ** 3 : null,
      realPath,
      drive: describeDriveLabel(realPath),
      experimental: input.radPath.startsWith(PATHS.benchDir) || (!matchFleet(input.radPath) && derivedFromFleetBase(input.radPath)),
    })
  }

  /* every preset yaml in the deploy directory appears — adding one needs no code change.
   * A preset whose container is absent AND not on removable media is another machine's
   * sample (the checked-in deploy dir ships the author's paths): listing it as a model
   * here would be a lie. Removable paths stay — an unmounted USB drive is expected. */
  const removableRadPath = /^\/(mnt|media|run\/media)\//
  try {
    if (existsSync(PATHS.deployDir)) {
      for (const f of readdirSync(PATHS.deployDir).filter((f) => f.endsWith(".yaml") && f !== "fleet.yaml").sort()) {
        const parsed = parseSimplePresetYaml(join(PATHS.deployDir, f))
        if (!parsed.radPath) continue
        if (!existsSync(parsed.radPath) && !removableRadPath.test(parsed.radPath)) continue
        addCandidate({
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
    if (e.radPath) addCandidate({ radPath: e.radPath, sourceType: "rad" })
  }

  /* loose .rad files on any drive, fleet or not */
  const scannedRadPaths = scanLocalRadFiles(
    fleetEntries.map((e) => dirname(e.radPath)).filter(Boolean),
    3,
  )
  for (const full of scannedRadPaths) {
    addCandidate({ radPath: full, sourceType: "rad" })
  }

  /* Replicated containers are one logical model. The fleet-configured copy is primary;
   * otherwise a local fast copy beats a USB bridge copy, and bench artifacts never win
   * over a normal install. Every other copy stays visible on the primary entry. */
  const exactFleetPaths = new Set(fleetEntries.map((e) => e.radPath).filter(Boolean))
  const fastLocalRe = /\/\.local\/share\/radiance\/(fast|hot)\//
  const removableRe = /^\/(mnt|media)\//
  const rankCandidate = (c: RadCandidate): number =>
    (exactFleetPaths.has(c.radPath) ? (c.sizeBytes !== null ? 1000 : -100) : 0)
    + (c.experimental ? -300 : 0)
    + (!removableRe.test(c.realPath) ? 160 : 0)
    + (fastLocalRe.test(c.realPath) ? 60 : 0)
    + (c.yamlPath ? 20 : 0)
    + (c.sizeBytes !== null ? 10 : 0)

  const groups = new Map<string, RadCandidate[]>()
  for (const c of candidates) {
    const key = basename(c.radPath).toLowerCase()
    const group = groups.get(key) ?? []
    group.push(c)
    groups.set(key, group)
  }

  const pushPreset = (primary: RadCandidate, group: RadCandidate[]) => {
    const yamlMeta = group.find((c) => c.yamlPath)
    const input: CandidateInput & { sizeGiB: number | null; realPath: string; drive: string; experimental: boolean } = {
      ...primary,
      yamlPath: primary.yamlPath ?? yamlMeta?.yamlPath,
      sourceType: (primary.yamlPath ?? yamlMeta?.yamlPath) ? "preset" : "rad",
      yamlCtx: primary.yamlCtx ?? yamlMeta?.yamlCtx,
      yamlKv: primary.yamlKv ?? yamlMeta?.yamlKv,
      yamlPlacement: primary.yamlPlacement ?? yamlMeta?.yamlPlacement,
    }
    const fleetMatch = matchFleet(input.radPath)
    const sizeGiB = input.sizeGiB
    const base = basename(input.radPath, ".rad")
    const familyTokens = [base.replace(/^(qwen|gemma|inkling|ling|lfm|glm|deepseek|ernie).*/i, "$1").toLowerCase()]
    const bench = matchBench([
      `radiance-${canonicalFleetShortId(fleetMatch ?? { aliases: [], id: base })}-tuned`,
      `radiance-${canonicalFleetShortId(fleetMatch ?? { aliases: [], id: base })}`,
      ...familyTokens.map((t) => `radiance-${t}`),
    ])
    const drive = input.drive
    const id = claimId(
      fleetMatch ? canonicalFleetShortId(fleetMatch) : base.replace(/-highctx$/, ""),
    )
    const friendlyName = fleetMatch ? fleetDisplayName(fleetMatch) : humanizeModelTitle(base)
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
      experimental: input.experimental,
    })
    const uniqueFiles = new Map<string, RadCandidate>()
    for (const c of group.slice().sort((a, b) => rankCandidate(b) - rankCandidate(a))) {
      if (!uniqueFiles.has(c.realPath)) uniqueFiles.set(c.realPath, c)
    }
    const copies = uniqueFiles.size > 1
      ? Array.from(uniqueFiles.values()).map((c) => ({
          path: c.radPath,
          drive: c.drive,
          sizeGiB: c.sizeGiB,
          primary: c.realPath === input.realPath,
        }))
      : undefined
    const distinctSizes = new Set(group.map((c) => c.sizeBytes).filter((v): v is number => v !== null))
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
      copies,
      copySizeMismatch: distinctSizes.size > 1,
      experimental: input.experimental,
    })
  }

  for (const group of groups.values()) {
    const primary = group.slice().sort((a, b) => rankCandidate(b) - rankCandidate(a))[0]!
    pushPreset(primary, group)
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
        incompatibleReason = "BitsAndBytes 4-bit HF quant is not supported by Empyrean (use unquantised BF16 HF weights or a pre-built .rad)."
      } else if (!SUPPORTED_HF_ARCHS.has(archId)) {
        compatible = false
        incompatibleReason = `Architecture '${modelType}' has no Empyrean plugin yet.`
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
        compatNote = "HF F16 LFM3 — auto-casts F16 non-quant weights to BF16 for Empyrean."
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
            ? `Empyrean cannot convert ${arch} GGUF${ftype >= 0 ? ` (ftype ${ftype})` : ""} — use HF BF16 weights or a pre-built .rad, or run this GGUF in rxinfer/llama.cpp.`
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
  if (!t) return "(run 'empyrean-mesh tunnel status' to initialize)"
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
    onOutput(`empyrean server failed to start: ${err.message}`)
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
    onOutput(`empyrean server stop failed: ${err.message}`)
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
  /* the binary explains its own failures on stderr — keep the last substantive line so a
   * failure toast can say WHY, not just "exit 1". ring of 4: the true cause is often
   * followed by summary noise. */
  const recentLines: string[] = []
  const pump = (buf: Buffer) => {
    for (const l of buf.toString("utf8").split("\n")) {
      if (l.trim()) {
        recentLines.push(l.trim())
        if (recentLines.length > 4) recentLines.shift()
        onOutput(l)
      }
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


/* the serve script's exit code alone is a dead end — the actual cause lives in the server
 * log, and fatal lines print BEFORE the startup report, so a plain tail misses them.
 * grep the E-lines (then W-lines) from the log tail and return the first substantive one. */
export function diagnoseServerStartFailure(logFile = "/tmp/rx9060xt-radiance.log"): string {
  try {
    if (!existsSync(logFile)) return "no server log found — the serve script never launched the engine"
    const lines = readFileSync(logFile, "utf8").split("\n")
    const tail = lines.slice(-400)
    const errLine = tail.find((l) => /^E /.test(l)) ?? tail.find((l) => /\b(fatal|refused|cannot bind|address already in use)\b/i.test(l))
    if (errLine) return errLine.trim().slice(0, 200)
    const warnLine = tail.find((l) => /^W /.test(l))
    if (warnLine) return warnLine.trim().slice(0, 200)
    return "server exited without an error line — check the Logs tab"
  } catch {
    return "could not read the server log"
  }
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
  onDone: (res: { ok: boolean; code: number; applied: boolean; reloadOk: boolean; reloadDetail: string; lastLine: string }) => void,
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
  /* the binary explains its own failures on stderr — keep the last substantive line so a
   * failure toast can say WHY, not just "exit 1". ring of 4: the true cause is often
   * followed by summary noise. */
  const recentLines: string[] = []
  const pump = (buf: Buffer) => {
    for (const l of buf.toString("utf8").split("\n")) {
      if (l.trim()) {
        recentLines.push(l.trim())
        if (recentLines.length > 4) recentLines.shift()
        onOutput(l)
      }
    }
  }
  child.stdout?.on("data", pump)
  child.stderr?.on("data", pump)
  child.on("error", (err: Error) => {
    onOutput(`rad-autotune failed to start: ${err.message}`)
    onDone({ ok: false, code: 1, applied: false, reloadOk: false, reloadDetail: err.message, lastLine: err.message })
  })
  child.on("close", async (code) => {
    const rc = code ?? 1
    const applied = rc === 0 && Boolean(opts.apply)
    let reloadOk = false
    let reloadDetail = "apply was not requested"
    if (applied) {
      try {
        const r = await execFileAsync("bash", [PATHS.serveScript, "reload"], { timeout: 15000 })
        reloadDetail = [r.stdout, r.stderr].filter(Boolean).join("\n").trim()
        /* the script prints nothing on some success paths; a clean exit means the render,
         * validation, and the server's /admin/reload all accepted */
        reloadOk = true
        onOutput("✔ Live Fleet reloaded with newly tuned model.")
      } catch (err) {
        /* This failure is load-bearing, not noise: the yaml edit is real, but nothing reached
         * the server. The classic cause is a server started outside the serve script (no
         * pid/meta tracking — the script answers "Empyrean is not running"), and the user
         * must hear it, because their next click was never going to work either. */
        const e = err as { stdout?: string; stderr?: string; message?: string }
        reloadDetail = [e.stdout, e.stderr, e.message].filter(Boolean).join("\n").trim()
        onOutput(`⚠ fleet reload failed: ${reloadDetail.split("\n")[0] || "unknown error"}`)
      }
    }
    /* prefer the first error-class line from the tail (E-prefix or 'error'/'refused' wording);
     * the very last line is usually a summary that says nothing */
    const errLine =
      [...recentLines].reverse().find((l) => /^(E |error|✗|refus)/i.test(l) || l.includes("failed") || l.includes("refused")) ??
      recentLines[recentLines.length - 1] ??
      ""
    onDone({ ok: rc === 0, code: rc, applied, reloadOk, reloadDetail, lastLine: errLine })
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

export interface ContainerSupport {
  supported: boolean
  /** empty when supported; the plain-language why + remedy when not */
  reason: string
}

/** Classify rad-info -v output for serveability on this box — pure, unit-tested.
 *  The unsupported classes are engine-kernel facts, not file-format opinions:
 *  a container the gfx1200 device bands cannot read fails at load with
 *  'unsupported' no matter how healthy it looks structurally. */
export function classifyRadInfoVerbose(text: string): ContainerSupport {
  if (/ffn_\w*exps\.\d+\.weight\s+trellis:/m.test(text)) {
    return {
      supported: false,
      reason:
        "expert weights are trellis-encoded — this GPU's kernel bands cannot read that encoding (upstream radiance bug #1389). Remedy: reconvert from the source checkpoint in the convert kit; the trellis container itself cannot be transcoded.",
    }
  }
  return { supported: true, reason: "" }
}

/* Detection results cached by realpath+mtime; scans prime async so the models
 * view never blocks on a 14 MB rad-info dump. Unknown means not yet scanned —
 * the view must not guess in either direction. */
const supportCache = new Map<string, { mtimeMs: number; support: ContainerSupport }>()
const supportInFlight = new Set<string>()

export function containerSupportCached(radPath: string): ContainerSupport | null {
  try {
    const real = realpathSync(radPath)
    const hit = supportCache.get(real)
    if (!hit) return null
    return hit.mtimeMs === statSync(real).mtimeMs ? hit.support : null
  } catch {
    return null
  }
}

/** Fire-and-forget rad-info scan; the cache fills in behind the next repaint. */
export function primeContainerSupport(radPath: string): void {
  let real = radPath
  try {
    real = realpathSync(radPath)
    if (!existsSync(real)) return
    const mtimeMs = statSync(real).mtimeMs
    const hit = supportCache.get(real)
    if ((hit && hit.mtimeMs === mtimeMs) || supportInFlight.has(real)) return
    supportInFlight.add(real)
    execFileAsync(PATHS.radInfoBin, ["-v", real], { maxBuffer: 32 * 1024 * 1024, timeout: 20000 })
      .then(({ stdout }) => {
        supportCache.set(real, { mtimeMs, support: classifyRadInfoVerbose(stdout) })
      })
      .catch(() => {
        /* unreadable or unparseable — leave unknown rather than misclassify */
      })
      .finally(() => supportInFlight.delete(real))
  } catch {
    // unmounted/inaccessible — no opinion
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
        `# Direct encrypted Tailnet endpoint (once peer joins your Tailscale net).`,
        `# The fleet is systemd-owned and already binds tailnet-wide — nothing to start.`,
        `# Tailnet-direct is KEYED by posture: mint a service key on the fleet box first`,
        `# (dashboard → keys, or the TUI keyring), then on the remote workstation:`,
        `hermes chat --provider custom --base-url http://${tailscaleIp || "100.x.y.z"}:${port}/v1 --api-key "$RADIANCE_API_KEY" -m qwen4-35b-a3b-disciplined-i4r`,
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
        "Bound to 127.0.0.1 (localhost only) — expose via LAN (--lan), Tailscale (--tailnet), or 'empyrean https enable'."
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
      "Server is stopped — run 'empyrean start', then choose a model in the dashboard or with 'empyrean fleet choose <id>'."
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
  const apiKey = resolveRadianceApiKey(cfg.apiKey)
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
  // Never inline resolved key material into printed copy-paste commands: scrollback,
  // tmux capture and screen shares are all leaks. The shell-expansion form works when
  // pasted anywhere — real key when the operator sourced fleet.env, the harmless dummy
  // otherwise (which keyless loopback/subnet accepts anyway).
  const keyArg = "\"${RADIANCE_API_KEY:-local}\""

  const localOmhCmd = `HERMES_HOME=${localOmhProfile} hermes chat --provider custom --base-url ${localBaseUrl} --api-key ${keyArg} -m ${modelId}${reasonSuffix}`
  const remoteOmhCmd = `hermes chat --provider custom --base-url ${openAiBaseUrl} --api-key ${keyArg} -m ${modelId}${reasonSuffix}`
  const curlCmd = `curl ${openAiBaseUrl}/models -H "Authorization: Bearer \${RADIANCE_API_KEY:-local}"`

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
  const apiKey = resolveRadianceApiKey(cfg.apiKey)
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`
  try {
    const resp = await fetch(`http://${probeHost}:${port}/admin/reload`, {
      method: "POST",
      headers,
      signal: AbortSignal.timeout(15000),
    })
    const body = await resp.text()
    return { ok: resp.ok, status: resp.status, message: humanizeFleetError(body, resp.status) }
  } catch (err) {
    /* a bare TypeError: fetch failed is a dead end — translate into what the user can act on */
    const cause = (err as { cause?: { code?: string } })?.cause?.code ?? ""
    if (cause === "ECONNREFUSED") {
      return { ok: false, status: 0, message: `server unreachable at ${probeHost}:${port} — it may have stopped; check Home` }
    }
    if (cause === "UND_ERR_HEADERS_TIMEOUT" || cause === "UND_ERR_BODY_TIMEOUT" || (err as Error).name === "TimeoutError") {
      return { ok: false, status: 0, message: `server did not answer in time — it may be saturated or mid-eviction; retry` }
    }
    return { ok: false, status: 0, message: cause ? `connection failed (${cause})` : String(err) }
  }
}

/* fleet error bodies are JSON — surface the engine's own message, not raw json in a toast */
export function humanizeFleetError(body: string, status: number): string {
  const trimmed = body.trim()
  if (!trimmed) return `HTTP ${status}`
  try {
    const parsed = JSON.parse(trimmed) as { error?: unknown; message?: unknown }
    const err = parsed.error
    if (typeof err === "string") return err
    if (err && typeof err === "object") {
      const eo = err as { message?: unknown }
      if (typeof eo.message === "string") return eo.message
    }
    if (typeof parsed.message === "string") return parsed.message
  } catch {
    // not json — plain-text error, return as-is
  }
  return trimmed.length > 240 ? `${trimmed.slice(0, 240)}…` : trimmed
}

export interface FleetAddVerification {
  found: boolean
  entryId: string
  detail: string
}

/**
 * The only trustworthy end of an autotune-and-add: the model visible in the live fleet API.
 * The chain behind it (yaml edit, runtime render, script reload, server accept) has several
 * independent failure points — a server started outside the serve script cannot be reloaded
 * at all — so the outcome is probed rather than the chain trusted. Matches the yaml entry by
 * model path (basename-tolerant, since the yaml may carry template variables or symlinked
 * paths), then polls /admin/fleet for that entry's id or aliases.
 */
export async function verifyFleetHasModel(
  cfg: RadTuiUserConfig,
  tel: TelemetrySnapshot,
  fleetYamlPath: string,
  radPath: string,
  timeoutMs = 8000,
): Promise<FleetAddVerification> {
  const entries = parseFleetYamlModels(fleetYamlPath)
  const wantBase = radPath.split("/").pop() ?? radPath
  const entry = entries.find((e) => e.radPath === radPath || e.radPath.split("/").pop() === wantBase)
  if (!entry) {
    return {
      found: false,
      entryId: "",
      detail: "no fleet.yaml entry names this container — the apply never landed",
    }
  }
  const port = tel.serverRunning && tel.serverPort > 0 ? tel.serverPort : cfg.port
  const probeHost = getLocalProbeHost(tel.serverHost)
  const apiKey = resolveRadianceApiKey(cfg.apiKey)
  const headers: Record<string, string> = {}
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`
  const names = new Set([entry.id, ...entry.aliases])
  const deadline = Date.now() + timeoutMs
  for (;;) {
    try {
      const resp = await fetch(`http://${probeHost}:${port}/admin/fleet`, {
        headers,
        signal: AbortSignal.timeout(1200),
      })
      if (resp.ok) {
        const fleet = parseFleetStatus(await resp.json())
        const hit = fleet?.models.find((m) => names.has(m.id) || m.aliases.some((a) => names.has(a)))
        if (hit) return { found: true, entryId: hit.id, detail: "" }
      }
    } catch {
      // server unreachable in this window — keep polling until the deadline
    }
    if (Date.now() >= deadline) break
    await new Promise((r) => setTimeout(r, 600))
  }
  return {
    found: false,
    entryId: entry.id,
    detail:
      `${entry.id} is in fleet.yaml but the running server does not expose it. The reload only ` +
      `reaches servers started through rx9060xt-serve.sh — restart with 'rx9060xt-serve.sh start fleet'.`,
  }
}


/* the fleet server can RETAIN vram with zero residents after heavy load/fail cycles —
 * observed on this box: 15.4 GiB held, 503s claiming no room on an empty card, fixed only
 * by restart. the user must be able to SEE this state or they will debug phantoms.
 * returns the held gib when the signature is present, null otherwise.
 * conservative thresholds: the desktop baseline is ~1.7-2 GiB, and small external use
 * (browser video) must not false-positive. */
export function detectVramLeakSignature(tel: TelemetrySnapshot): { heldGib: number } | null {
  if (!tel.serverRunning || !tel.fleet) return null
  const busy = tel.fleet.models.some((m) => m.state === "resident" || m.state === "loading")
  if (busy) return null
  const heldGib = tel.vramUsedBytes / 1024 ** 3
  if (heldGib < 3.5) return null
  return { heldGib: Math.round(heldGib * 10) / 10 }
}

export async function manageFleetModel(
  cfg: RadTuiUserConfig,
  tel: TelemetrySnapshot,
  modelId: string,
  action: "load" | "unload" | "park" | "choose",
): Promise<{ ok: boolean; status: number; message: string }> {
  const port = tel.serverRunning && tel.serverPort > 0 ? tel.serverPort : cfg.port
  const probeHost = getLocalProbeHost(tel.serverHost)
  const headers: Record<string, string> = {}
  const apiKey = resolveRadianceApiKey(cfg.apiKey)
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`
  const timeoutMs = action === "load" || action === "choose" ? 310_000 : 45_000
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
    return { ok: resp.ok, status: resp.status, message: humanizeFleetError(body, resp.status) }
  } catch (err) {
    /* a bare TypeError: fetch failed is a dead end — translate into what the user can act on */
    const cause = (err as { cause?: { code?: string } })?.cause?.code ?? ""
    if (cause === "ECONNREFUSED") {
      return { ok: false, status: 0, message: `server unreachable at ${probeHost}:${port} — it may have stopped; check Home` }
    }
    if (cause === "UND_ERR_HEADERS_TIMEOUT" || cause === "UND_ERR_BODY_TIMEOUT" || (err as Error).name === "TimeoutError") {
      return { ok: false, status: 0, message: `server did not answer in time — it may be saturated or mid-eviction; retry` }
    }
    return { ok: false, status: 0, message: cause ? `connection failed (${cause})` : String(err) }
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
    "# No key_env: loopback inference is keyless by operator-adjudicated posture.",
    "  - name: Empyrean Local (RX 9060 XT)",
    `    base_url: ${localBase}`,
    `    model: ${info.modelId}`,
  ].join("\n")

  const remoteYaml = [
    "# On your second workstation (~/.hermes/profiles/omh-tui/config.yaml):",
    "# Keyless when the traffic arrives through the vallum mesh tunnel or from a",
    "# server.keyless-subnet network (the home LAN, in the production posture).",
    "# Tailnet-DIRECT still needs a bearer key — uncomment and export it then:",
    "#   key_env: RADIANCE_API_KEY",
    `  - name: Empyrean RX 9060 XT (${modeLabel})`,
    `    base_url: ${remoteBase}`,
    `    model: ${info.modelId}`,
    ...(needsMediumReasoning(info.modelId) ? ["# Note: set agent.reasoning_effort: medium or pass --reasoning medium"] : []),
  ].join("\n")

  return {
    localYaml,
    remoteYaml,
    notes: [
      "Keys are optional by posture: loopback, the mesh tunnel, and keyless-subnet LANs need none.",
      "Only tailnet-direct and foreign-network clients need a Bearer key (env RADIANCE_API_KEY).",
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
  const effectiveKey = resolveRadianceApiKey(cfg.apiKey)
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


export interface SystemdUnitShow {
  activeState: string
  subState: string
  result: string
  nRestarts: number
}

/** Parse `systemctl --user show -p ActiveState,SubState,Result,NRestarts` key=value output. */
export function parseSystemdShow(out: string): SystemdUnitShow {
  const fields: Record<string, string> = {}
  for (const line of out.split("\n")) {
    const eq = line.indexOf("=")
    if (eq > 0) fields[line.slice(0, eq).trim()] = line.slice(eq + 1).trim()
  }
  return {
    activeState: fields.ActiveState ?? "",
    subState: fields.SubState ?? "",
    result: fields.Result ?? "",
    nRestarts: Number.parseInt(fields.NRestarts ?? "0", 10) || 0,
  }
}

export interface FleetUnitAssessment {
  known: boolean
  startLimited: boolean
  failed: boolean
  active: boolean
  restarts: number
}

/** The cascade-death signature: systemd's start rate limit tripped, so the unit stays
 * failed and auto-restart is OFF until someone runs reset-failed — the fleet looks
 * merely "down" but will never self-heal. This is the state that confused the operator
 * in the 2026-12-19 17:55 incident; surfacing it is the entire point. */
export function assessFleetUnit(show: SystemdUnitShow | null): FleetUnitAssessment {
  if (!show || !show.activeState) {
    return { known: false, startLimited: false, failed: false, active: false, restarts: 0 }
  }
  const startLimited =
    show.activeState === "failed" && (show.result === "start-limit-hit" || show.result === "start-limit")
  return {
    known: true,
    startLimited,
    failed: show.activeState === "failed",
    active: show.activeState === "active",
    restarts: show.nRestarts,
  }
}

export async function captureFleetUnitShow(): Promise<SystemdUnitShow | null> {
  try {
    const execFileAsync = promisify(execFile)
    const { stdout } = await execFileAsync(
      PATHS.systemctlBin,
      ["--user", "show", PATHS.fleetUnit, "-p", "ActiveState,SubState,Result,NRestarts"],
      { timeout: 4000 },
    )
    return parseSystemdShow(stdout)
  } catch {
    return null
  }
}

export type FleetTargetResolution =
  | { kind: "match"; id: string }
  | { kind: "ambiguous"; candidates: string[] }
  | { kind: "none" }

/** Canonical-id resolution for CLI verbs: exact first, then a unique prefix, then a
 * unique substring — the operator types `disciplined`, never
 * `qwen4-35b-a3b-disciplined-i4r`. Case-insensitive; ambiguity is reported with its
 * candidates, never guessed. Aliases are a dead layer and deliberately not consulted. */
export function resolveFleetModelTarget(models: Array<{ id: string }>, target: string): FleetTargetResolution {
  const t = target.toLowerCase()
  const exact = models.find((m) => m.id.toLowerCase() === t)
  if (exact) return { kind: "match", id: exact.id }
  const prefix = models.filter((m) => m.id.toLowerCase().startsWith(t))
  if (prefix.length === 1) return { kind: "match", id: prefix[0].id }
  if (prefix.length > 1) return { kind: "ambiguous", candidates: prefix.map((m) => m.id) }
  const sub = models.filter((m) => m.id.toLowerCase().includes(t))
  if (sub.length === 1) return { kind: "match", id: sub[0].id }
  if (sub.length > 1) return { kind: "ambiguous", candidates: sub.map((m) => m.id) }
  return { kind: "none" }
}

export interface AccessPosture {
  loopbackKeyless: boolean
  keylessRemoteAccess: boolean
  keylessSubnets: string[]
}

/** One-shot probe of the server's published access posture (/admin/access). Fail-open
 * to null — the teaching falls back to the generic truth rather than lie. */
export async function fetchAccessPosture(port: number, apiKey: string): Promise<AccessPosture | null> {
  try {
    const headers: Record<string, string> = {}
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`
    const resp = await fetch(`http://127.0.0.1:${port}/admin/access`, {
      headers,
      signal: AbortSignal.timeout(2000),
    })
    if (!resp.ok) return null
    const body = (await resp.json()) as Record<string, unknown>
    return {
      loopbackKeyless: body.loopback_keyless === true,
      keylessRemoteAccess: body.keyless_remote_access === true,
      keylessSubnets: Array.isArray(body.keyless_subnets)
        ? (body.keyless_subnets as unknown[]).filter((s): s is string => typeof s === "string")
        : [],
    }
  } catch {
    return null
  }
}

/** The truthful one-line answer to "do I need a key?" — derived from the server's own
 * published posture when reachable, generic-but-honest when not. The pre-posture fossil
 * taught "Bearer always" or "None (local only)"; both were wrong in opposite directions. */
export function formatAuthTeaching(posture: AccessPosture | null): string {
  if (!posture) {
    return "keyless on loopback; LAN/tailnet need a Bearer key unless server.keyless-subnet trusts the source network"
  }
  if (posture.keylessRemoteAccess) {
    return "no key required from anywhere (keyless-remote-access is ON — fully open posture)"
  }
  const zones: string[] = []
  if (posture.loopbackKeyless) zones.push("loopback")
  if (posture.keylessSubnets.length > 0) zones.push(`subnets ${posture.keylessSubnets.join(", ")}`)
  if (zones.length === 0) {
    return "Bearer key required everywhere (loopback-keyless is off)"
  }
  return `no key needed from ${zones.join(" + ")}; Bearer key required from other networks (tailnet/foreign)`
}

/* Tune files are named <arch>-x<N>-<GPU_Name_underscored>.tune and live in the deploy
 * dir (cached) and <RADIANCE_HOME>/tune/ (runtime). Match on the detected card's name so
 * doctor reports THIS machine's tuning state, not the repo author's. */
function findTuneForGpu(model: string): string | null {
  if (!model || model === "AMD GPU") return null
  const underscored = model.trim().replace(/\s+/g, "_")
  const candidates = new Set<string>([underscored])
  const noAmd = underscored.replace(/^AMD_/, "")
  if (noAmd !== underscored) candidates.add(noAmd)
  const tail = underscored.split("_").slice(-3).join("_")
  if (tail.length > 3) candidates.add(tail)
  for (const dir of [PATHS.deployDir, join(PATHS.radianceHome, "tune")]) {
    try {
      if (!existsSync(dir)) continue
      for (const f of readdirSync(dir)) {
        if (!f.endsWith(".tune")) continue
        for (const cand of candidates) {
          if (f.includes(cand)) return join(dir, f)
        }
      }
    } catch {
      // unreadable dir — keep looking
    }
  }
  return null
}

/* Telemetry's serverRunning can lag or miss a fleet started outside the TUI's pid/meta
 * files. Ask the port itself: an empyrean-shaped /health answer means the fleet is up
 * even when the watcher hasn't noticed (upstream report: own server flagged as
 * "unknown process" competing for its own port). */
async function probeFleetHealth(port: number): Promise<boolean> {
  try {
    const resp = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1500) })
    const j = (await resp.json().catch(() => null)) as { status?: string; models?: unknown } | null
    if (!j || typeof j !== "object") return false
    return j.status === "ok" || j.status === "loading" || j.status === "stopping" ||
      (j.models !== undefined && typeof j.models === "object")
  } catch {
    return false
  }
}

/* Doctor checks live in small named builders so the orchestration in runDoctorChecks stays
 * a flat list of checks. Each keeps the exact status/summary/fix wording the doctor contract
 * and its tests depend on. */
export function doctorFleetConfig(fleetRaw: string, fleetEntries: FleetYamlEntry[]): DoctorCheck {
  if (!fleetRaw || fleetEntries.length === 0) {
    return {
      id: "fleet-config",
      category: "Fleet Config",
      status: "warn",
      summary: fleetRaw ? "fleet.yaml present but no parseable model entries" : "no fleet.yaml — hot-swap fleet mode unavailable",
      fixHint: `Check ${PATHS.fleetYaml}`,
    }
  }
  const health = analyzeFleetConfigHealth(fleetRaw, fleetEntries, existsSync)
  const problems: string[] = []
  if (health.missingIds.length > 0) problems.push(`${health.missingIds.length}/${health.entryCount} model files missing (${health.missingIds.join(", ")})`)
  if (health.deadPrefixEntries > 0) problems.push(`${health.deadPrefixEntries} entr${health.deadPrefixEntries === 1 ? "y" : "ies"} with prefix-cache-save but no prefix-cache-mib — saves nothing`)
  if (health.hardcodedMounts > 0) problems.push(`${health.hardcodedMounts} hardcoded /mnt path${health.hardcodedMounts === 1 ? "" : "s"}`)
  return {
    id: "fleet-config",
    category: "Fleet Config",
    status: health.missingIds.length > 0 ? "fail" : problems.length > 0 ? "warn" : "pass",
    summary: problems.length > 0
      ? problems.join(" · ")
      : `${health.entryCount} fleet entries, all model files present`,
    fixHint: health.missingIds.length > 0
      ? "Mount the model drive or fix the paths — empyrean --check does NOT verify model files exist, so the server dies cryptically ~30s into startup otherwise."
      : health.deadPrefixEntries > 0
        ? "Add prefix-cache-mib: <size> next to prefix-cache-save, or drop the dead key (autotune emits this — see Phase 2 fix)."
        : health.hardcodedMounts > 0
          ? "Prefer ${RADIANCE_RAD_DIR} over absolute /mnt paths — they break when the drive mounts elsewhere or not at all."
          : undefined,
  }
}

export function doctorKvCapacity(fleetUp: boolean, fleetHealthOk: boolean, tel: TelemetrySnapshot): DoctorCheck {
  if (fleetUp && tel.liveStats && tel.liveStats.kvTokensTotal > 0) {
    const cap = assessKvCapacity(tel.liveStats, tel.loadedMaxCtx)
    return {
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
    }
  }
  if (fleetUp && !tel.loadedModelId) {
    return {
      id: "kv-capacity",
      category: "KV Cache Headroom",
      status: "pass",
      summary: "no model loaded — KV backing is checked once a model is resident",
    }
  }
  if (fleetUp) {
    return {
      id: "kv-capacity",
      category: "KV Cache Headroom",
      status: "warn",
      summary: fleetHealthOk && !tel.serverRunning
        ? "server answering /health but telemetry hasn't attached — KV capacity stats unavailable"
        : "server running but KV capacity stats unavailable — cannot verify backing",
      fixHint: "Check /stats on the server; older empyrean builds may not expose kv_tokens_total.",
    }
  }
  return {
    id: "kv-capacity",
    category: "KV Cache Headroom",
    status: "pass",
    summary: "server not running — backing is assessed live in the Models tab when serving",
  }
}

export function doctorKvCalibration(tel: TelemetrySnapshot, entries: FleetYamlEntry[]): DoctorCheck | null {
  const loaded = tel.loadedModelId
  const entry = entries.find((e) => e.id === loaded || e.aliases.includes(loaded))
  if (tel.serverRunning && entry && entry.autotuneKvTokens > 0 && tel.liveStats && tel.liveStats.kvTokensTotal > 0) {
    const drift = assessKvDrift(tel.liveStats.kvTokensTotal, entry.autotuneKvTokens)
    return {
      id: "kv-calibration",
      category: "Autotune Calibration",
      status: drift.severity === "drift" ? "warn" : "pass",
      summary: `${entry.id}: ${drift.message}`,
      fixHint:
        drift.severity === "drift"
          ? "Report the measured/predicted pair — it recalibrates kv_pool_mib for this architecture. The prediction lives in fleet.yaml metadata (autotune-kv-tokens)."
          : undefined,
    }
  }
  if (tel.serverRunning && entry && entry.autotuneKvTokens === 0) {
    return {
      id: "kv-calibration",
      category: "Autotune Calibration",
      status: "pass",
      summary: `${entry.id}: no autotune prediction recorded — re-run rad-autotune --apply to enable drift tracking`,
    }
  }
  return null
}

export function doctorEndpointExposure(fleetUp: boolean, tel: TelemetrySnapshot, cfg: RadTuiUserConfig): DoctorCheck {
  const exposed = fleetUp && tel.serverHost && tel.serverHost !== "127.0.0.1" && tel.serverHost !== "::1" && tel.serverHost !== "localhost"
  const keyed = Boolean(resolveRadianceApiKey(cfg.apiKey))
  return {
    id: "bind-auth",
    category: "Endpoint Exposure",
    status: !fleetUp ? "pass" : !exposed ? "pass" : keyed ? "pass" : "warn",
    summary: !fleetUp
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
  }
}

export function doctorMemlock(): DoctorCheck {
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
  return {
    id: "rlimit-memlock",
    category: "Pinned RAM Limit",
    status: memlockOk ? "pass" : "warn",
    summary: `Max locked memory (RLIMIT_MEMLOCK): ${memlockDesc}`,
    fixHint: memlockOk ? undefined : "Low memlock limit can restrict pinned host RAM for MoE offloading (ulimit -l unlimited).",
  }
}

export async function doctorNetworkFirewall(cfg: RadTuiUserConfig, tel: TelemetrySnapshot): Promise<DoctorCheck> {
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
  return {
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
  }
}

export async function doctorOmhHermes(cfg: RadTuiUserConfig): Promise<DoctorCheck> {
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
  return {
    id: "omh-hermes",
    category: "OMH & Hermes",
    status: !hasHermes ? "fail" : hasOmh && hasOmhProfile ? (reasoningHighWarn ? "warn" : "pass") : "warn",
    summary: `omh: ${hasOmh ? "installed" : "missing"}, hermes: ${hasHermes ? "installed" : "missing"}, profile omh-tui: ${hasOmhProfile ? "ready" : "missing"}${reasoningHighWarn ? " (default reasoning_effort=high)" : ""}`,
    fixHint: !hasHermes
      ? "Install hermes CLI before running 'empyrean omh'."
      : reasoningHighWarn
        ? "Note: omh-tui defaults to reasoning_effort=high; 'empyrean omh' automatically passes '--reasoning medium' when serving Qwen 3.8 27B."
        : undefined,
  }
}

export async function runDoctorChecks(cfg: RadTuiUserConfig, tel: TelemetrySnapshot): Promise<DoctorCheck[]> {
  const checks: DoctorCheck[] = []

  // 1. Empyrean binaries & tune cache — keyed on THIS machine's GPU. The old check
  // hard-coded the author's gfx1200 tune and reported PASS on every other card
  // (upstream report §9): a gfx1030 host "had" a tune it never ran.
  const hasRadiances = existsSync(PATHS.radianceBin) && existsSync(PATHS.radConvertBin) && existsSync(PATHS.serveScript)
  const gpuFact = probeGpu()
  const tuneHit = findTuneForGpu(gpuFact.model)
  const tuneNote = tuneHit ? ` (${basename(tuneHit)})` : gpuFact.present ? ` (no tune for ${gpuFact.model})` : ""
  checks.push({
    id: "radiance-bins",
    category: "Empyrean Engine",
    status: hasRadiances ? (!gpuFact.present || tuneHit ? "pass" : "warn") : "fail",
    summary: hasRadiances
      ? `empyrean + rad-convert + rx9060xt-serve.sh present${tuneNote || " (tune file missing)"}`
      : "Missing Empyrean binary or rx9060xt-serve.sh",
    fixHint: hasRadiances
      ? !gpuFact.present || tuneHit
        ? undefined
        : `Run rad-tune for ${gpuFact.model} — kernels run untuned until <RADIANCE_HOME>/tune/ has a matching file.`
      : `Rebuild Empyrean at ${PATHS.radianceRoot}`,
  })

  // 1b. Fleet unit supervision health — the start-limit cascade trap. When systemd's
  // rate limit trips (3 tries/10min), the unit stays failed and auto-restart is OFF:
  // the fleet looks merely "down" but will never self-heal until reset-failed. This
  // exact state confused the operator in the 2026-12-19 incident.
  {
    const unit = assessFleetUnit(await captureFleetUnitShow())
    if (unit.known) {
      checks.push({
        id: "fleet-unit-supervision",
        category: "Empyrean Engine",
        status: unit.startLimited ? "fail" : unit.failed ? "warn" : "pass",
        summary: unit.startLimited
          ? `systemd rate-limited ${PATHS.fleetUnit} — auto-restart is OFF, the fleet will NOT self-heal`
          : unit.failed
            ? `${PATHS.fleetUnit} is in failed state (but rate limit not tripped — start will be retried)`
            : unit.active
              ? `${PATHS.fleetUnit} supervised by systemd (active${unit.restarts > 0 ? `, ${unit.restarts} restart(s) since boot` : ""})`
              : `${PATHS.fleetUnit} inactive — systemd supervision ready`,
        fixHint: unit.startLimited
          ? `systemctl --user reset-failed ${PATHS.fleetUnit} && empyrean start`
          : unit.failed
            ? `journalctl --user -u ${PATHS.fleetUnit} -e — then empyrean start`
            : undefined,
      })
    }
  }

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
    /* One root is a normal all-local install, not a warning — only zero roots (or
     * presets whose containers are missing everywhere) deserves noise. */
    status: roots.length >= 1 ? "pass" : "fail",
    summary: `${roots.length} model root(s) mounted (${tunedCount} presets, ${extraRadCount} extra .rad, ${sources.length} convert sources)`,
    fixHint:
      roots.length >= 1
        ? undefined
        : "No model roots found — set RADIANCE_RAD_DIR / RADIANCE_MODEL_DIRS or mount a drive with .rad containers.",
  })

  // 3. GPU VRAM & competing inference ports
  const usedGB = (tel.vramUsedBytes / 1024 ** 3).toFixed(2)
  const totalGB = (tel.vramTotalBytes / 1024 ** 3).toFixed(2)
  const [p8097, p8098, p8099] = await Promise.all([isPortListening(8097), isPortListening(8098), isPortListening(8099)])
  /* A busy 8098 that answers /health with the fleet shape is our own server the
   * telemetry missed — not a competitor. */
  const fleetHealthOk = !tel.serverRunning && p8098 ? await probeFleetHealth(8098) : false
  const fleetUp = tel.serverRunning || fleetHealthOk
  const competing: string[] = []
  if (p8097) competing.push("8097 (llama-router)")
  if (p8099) competing.push("8099 (rxinfer)")
  if (p8098 && !fleetUp) competing.push("8098 (unknown process)")
  const vramHighIdle = !fleetUp && tel.vramUsedBytes > 3.8 * 1024 ** 3
  checks.push({
    id: "gpu-vram-ports",
    category: "GPU & Ports",
    status: competing.length > 0 || vramHighIdle ? "warn" : "pass",
    summary: `AMD GPU VRAM ${usedGB}/${totalGB} GB · Port ${cfg.port || 8098} ${p8098 ? (fleetUp ? "active (Empyrean)" : "busy") : "free"}${competing.length ? ` · Other active: ${competing.join(", ")}` : ""}`,
    fixHint:
      competing.length > 0
        ? "Something else owns those ports — `ss -ltnp` shows the pids; stop them before starting large 64K+ models."
        : vramHighIdle
          ? "Check GPU processes with rocm-smi before launching a 14+ GB model."
          : undefined,
  })

  // 3b. Fleet config health — model files, dead prefix-cache keys, hardcoded mounts.
  {
    let fleetRaw = ""
    try {
      fleetRaw = existsSync(PATHS.fleetYaml) ? readFileSync(PATHS.fleetYaml, "utf8") : ""
    } catch {
      // ignore
    }
    checks.push(doctorFleetConfig(fleetRaw, parseFleetYamlModels(PATHS.fleetYaml)))
  }

  // 3c. KV cache backing against a live server (or the /health probe that found it).
  checks.push(doctorKvCapacity(fleetUp, fleetHealthOk, tel))

  // 3d. Autotune calibration drift between the recorded prediction and live KV capacity.
  {
    const calibration = doctorKvCalibration(tel, parseFleetYamlModels(PATHS.fleetYaml))
    if (calibration) checks.push(calibration)
  }

  // 3e. Exposure posture: a non-loopback bind without an API password is open.
  checks.push(doctorEndpointExposure(fleetUp, tel, cfg))

  // 4. RLIMIT_MEMLOCK
  checks.push(doctorMemlock())

  // 5. Tailscale & UFW firewall readiness
  checks.push(await doctorNetworkFirewall(cfg, tel))

  // 6. OMH & Hermes integration
  checks.push(await doctorOmhHermes(cfg))

  // 7. Vercel Labs portless
  const hasPortless = existsSync(PATHS.portlessBin)
  checks.push({
    id: "portless",
    category: "Named Local URL (portless)",
    status: hasPortless ? "pass" : "warn",
    summary: hasPortless
      ? tel.portlessUrl
        ? `portless installed · active route at ${tel.portlessUrl}/v1`
        : "portless installed · inactive (start with 'empyrean proxy start')"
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

  // 9. Vallum PQC (native in empyrean-mesh via vallum-protocol + vallum-tokio)
  const radcoreBin = findRadcoreBin()
  const vallumReady = Boolean(radcoreBin) || tel.vallumAvailable
  checks.push({
    id: "vallum",
    category: "Vallum PQC Tunnel",
    status: vallumReady ? "pass" : "warn",
    summary: radcoreBin
      ? `Native empyrean-mesh PQC tunnel ready (${tel.tunnelSuite || "0x0007 PostLatticeDecaf448Dual"}, ${tel.tunnelRunning ? `running on ${tel.tunnelListenAddr}` : "standby"}, ${tel.tunnelAuthorizedPeers ?? 0} peer(s))`
      : tel.vallumAvailable
        ? "vallum-demo installed and ready"
        : "empyrean-mesh binary not found — build empyrean-mesh for native Vallum 0x0007 tunnel",
    fixHint: vallumReady
      ? undefined
      : `Build empyrean-mesh: cargo build --release --manifest-path ${PATHS.appRoot}/radcore/Cargo.toml`,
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

  // 10. Host performance & harness cache hygiene (CPU-vendor IOMMU check, swap, stale caches)
  {
    let cpuVendor = ""
    let cmdline = ""
    let swapUsedBytes = 0
    const staleCtxEntries: string[] = []
    try {
      const cpuinfo = readFileSync("/proc/cpuinfo", "utf8")
      const m = /^vendor_id\s*:\s*(.+)$/m.exec(cpuinfo)
      if (m) cpuVendor = m[1]!.trim()
    } catch { /* non-linux or unreadable */ }
    try {
      cmdline = readFileSync("/proc/cmdline", "utf8").trim()
    } catch { /* ignore */ }
    try {
      const meminfo = readFileSync("/proc/meminfo", "utf8")
      const tot = /^SwapTotal:\s+(\d+)\s+kB$/m.exec(meminfo)
      const free = /^SwapFree:\s+(\d+)\s+kB$/m.exec(meminfo)
      if (tot && free) swapUsedBytes = Math.max(0, (Number(tot[1]) - Number(free[1])) * 1024)
    } catch { /* ignore */ }
    const fleetCtxById = new Map<string, number>()
    for (const e of parseFleetYamlModels(PATHS.fleetYaml)) {
      if (e.ctx > 0) fleetCtxById.set(e.id, e.ctx)
    }
    const cachePath = join(homedir(), ".hermes", "context_length_cache.yaml")
    try {
      if (existsSync(cachePath) && fleetCtxById.size > 0) {
        const lines = readFileSync(cachePath, "utf8").split("\n")
        for (let i = 0; i < lines.length; i++) {
          const line = lines[i]!
          const m = /^\s+([^@\s]+)@http:\/\/(?:127\.0\.0\.1|localhost|[^:]+):8098(?:\/v1)?\/?:\s*(\d+)?\s*$/.exec(line)
          if (!m) continue
          const modelId = m[1]!
          const val = m[2] ? Number(m[2]) : Number((lines[i + 1] ?? "").trim())
          const liveCtx = fleetCtxById.get(modelId)
          if (liveCtx && val > 0 && val < liveCtx) {
            staleCtxEntries.push(`${modelId} cached=${val} < live=${liveCtx}`)
          }
        }
      }
    } catch { /* ignore */ }
    checks.push(...analyzeHostPerf({ cpuVendor, cmdline, swapUsedBytes, staleCtxEntries }))
  }

  return checks
}

export interface HostPerfInput {
  cpuVendor: string
  cmdline: string
  swapUsedBytes: number
  staleCtxEntries: string[]
}

export function analyzeHostPerf(info: HostPerfInput): DoctorCheck[] {
  const out: DoctorCheck[] = []
  const isIntel = /GenuineIntel|intel/i.test(info.cpuVendor)
  if (isIntel && /\bamd_iommu=off\b/.test(info.cmdline)) {
    out.push({
      id: "host-iommu-flag",
      category: "Host Performance",
      status: "warn",
      summary: "Intel CPU detected with amd_iommu=off — IOMMU stays in DMA-FQ (10–21% host-pool prefill penalty)",
      fixHint: "Replace amd_iommu=off with iommu=pt in your bootloader config and reboot.",
    })
  }
  const swapGiB = info.swapUsedBytes / 1024 ** 3
  if (info.swapUsedBytes > 1024 ** 3) {
    out.push({
      id: "host-swap-pressure",
      category: "Host Performance",
      status: "warn",
      summary: `${swapGiB.toFixed(2)} GiB of swap is in use — host page faults can stall MoE/expert steps`,
      fixHint: "Close heavy idle background apps or add RAM to keep host-pool pages resident.",
    })
  }
  if (info.staleCtxEntries.length > 0) {
    out.push({
      id: "hermes-ctx-cache",
      category: "Harness Sync",
      status: "warn",
      summary: `Stale Hermes context cache: ${info.staleCtxEntries.join(", ")}`,
      fixHint: "Run: empyrean connect http://127.0.0.1:8098",
    })
  }
  return out
}

export function generateSystemdUnit(opts: { preset: string; bindFlag: string; port: number }): string {
  const radtuiEntry = join(PATHS.appRoot, "src", "index.ts")
  const execFlags = [opts.preset || "qwen38", opts.bindFlag || "--lan", "--port", String(opts.port || 8098)].join(" ")
  return `[Unit]
Description=Empyrean RX 9060 XT Inference Server (${opts.preset || "qwen38"})
After=network-online.target

[Service]
Type=forking
PIDFile=${PATHS.pidFile}
WorkingDirectory=${PATHS.appRoot}
EnvironmentFile=-${PATHS.envFile}
ExecStart=/usr/bin/env node --no-warnings ${radtuiEntry} start ${execFlags}
ExecStop=/usr/bin/env node --no-warnings ${radtuiEntry} stop
TimeoutStartSec=180
TimeoutStopSec=150
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
`
}
