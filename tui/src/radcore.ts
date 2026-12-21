import { type ChildProcess, execFile, spawn } from "node:child_process"
import { existsSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"
import { PATHS } from "./config.ts"

const execFileAsync = promisify(execFile)

export interface RadcoreGpuMetrics {
  card: string
  vram_used_bytes: number
  vram_total_bytes: number
  vram_ratio: number
  gpu_busy_percent: number | null
  temp_c: number | null
  power_watts: number | null
}

export interface RadcoreRadianceProbe {
  server_running: boolean
  server_pid: number | null
  server_host: string
  server_port: number
  server_target: string
  health_ok: boolean
  auth_required: boolean
  api_ready: boolean
  loaded_model_id: string
  loaded_max_ctx: number
  load_seconds: number | null
  api_models?: Array<{ id?: string; max_model_len?: number; parent?: string; state?: string }>
  fleet: unknown
  memory: unknown
  stats: unknown
}

export interface RadcoreNetworkStatus {
  lan_ip: string
  lan_subnet: string
  ufw_enabled: boolean
  tailscale_online: boolean
  tailscale_ip: string
  tailscale_host: string
  tailscale_dns_name: string
  tailscale_https_url: string
  tailscale_peers: Array<{ name: string; ip: string; online: boolean; os: string }>
}

export interface RadcoreTunnelStatus {
  suite: string
  identity_path: string
  public_line: string
  peers_file: string
  authorized_peer_count: number
  running: boolean
  active_mode: string
  listen_addr: string
  target_addr: string
  pid: number | null
  sessions_total?: number
  sessions_active?: number
  last_session_unix?: number
  last_attested_pin?: string
}

export interface RadcoreTelemetryPayload {
  timestamp_ms: number
  gpu: RadcoreGpuMetrics
  radiance: RadcoreRadianceProbe
  network: RadcoreNetworkStatus
  tunnel: RadcoreTunnelStatus
}

export interface RadcorePreflightResult {
  ok: boolean
  estimated_size: string
  summary: string
  error: string
}

export interface RadcoreScanResult {
  roots: string[]
  rad_files: Array<{ path: string; name: string; size_bytes: number; drive_label: string }>
  recipes: Array<{
    name: string
    path: string
    summary: string
    requires_calib: boolean
    requires_imatrix: boolean
    required_set_flags: string[]
  }>
  convert_sources: Array<{
    id: string
    name: string
    kind: "hf" | "gguf"
    path: string
    size_bytes: number
    model_type: string
    suggested_recipe: string
    compat_note: string
    compatible: boolean
    incompatible_reason?: string | null
    extra_quant_flags: string[]
  }>
}

export function findRadcoreBin(): string | null {
  const candidates = [
    process.env.RADTUI_RADCORE_BIN || "",
    PATHS.radcoreBin,
    join(PATHS.appRoot, "radcore", "target", "release", "empyrean-mesh"),
    join(homedir(), ".local", "bin", "empyrean-mesh"),
  ]
  for (const c of candidates) {
    if (c && c.includes("/") && existsSync(c)) return c
  }
  return null
}

export async function runRadcoreTelemetry(port: number, apiKey = ""): Promise<RadcoreTelemetryPayload | null> {
  const bin = findRadcoreBin()
  if (!bin) return null
  try {
    const args = ["telemetry", "--port", String(port), "--json"]
    const explicitKey = apiKey.trim()
    const { stdout } = await execFileAsync(bin, args, {
      env: {
        ...process.env,
        RADIANCE_ROOT: PATHS.radianceRoot,
        ...(explicitKey ? { RADIANCE_API_KEY: explicitKey } : {}),
      },
      timeout: 3500,
    })
    return JSON.parse(stdout) as RadcoreTelemetryPayload
  } catch {
    return null
  }
}

export async function runRadcoreScan(extraRoots: string[] = []): Promise<RadcoreScanResult | null> {
  const bin = findRadcoreBin()
  if (!bin) return null
  try {
    const args = ["scan", "--recipes-dir", PATHS.recipesDir, "--json"]
    for (const r of extraRoots) {
      if (r) args.push("--root", r)
    }
    const { stdout } = await execFileAsync(bin, args, {
      env: { ...process.env, RADIANCE_ROOT: PATHS.radianceRoot },
      timeout: 6000,
      maxBuffer: 8 * 1024 * 1024,
    })
    return JSON.parse(stdout) as RadcoreScanResult
  } catch {
    return null
  }
}

export async function runRadcorePreflight(opts: {
  sourcePath: string
  recipePath?: string
  maxCtx: number
  setFlags?: string[]
  quantFlags?: string[]
}): Promise<RadcorePreflightResult | null> {
  const bin = findRadcoreBin()
  if (!bin) return null
  const args = [
    "preflight",
    opts.sourcePath,
    "--max-ctx",
    String(opts.maxCtx),
    "--rad-convert-bin",
    PATHS.radConvertBin,
    "--radiance-home",
    PATHS.radianceHome,
    "--json",
  ]
  if (opts.recipePath) args.push("--recipe", opts.recipePath)
  for (const s of opts.setFlags ?? []) {
    if (s.trim()) args.push("--set", s.trim())
  }
  for (const q of opts.quantFlags ?? []) {
    if (q.trim()) args.push("--quant", q.trim())
  }
  try {
    const { stdout } = await execFileAsync(bin, args, {
      env: { ...process.env, RADIANCE_ROOT: PATHS.radianceRoot, RADIANCE_HOME: PATHS.radianceHome },
      timeout: 15000,
    })
    return JSON.parse(stdout) as RadcorePreflightResult
  } catch {
    return null
  }
}

export function startRadcoreWatch(
  opts: { port: number; intervalMs?: number; apiKey?: string; passive?: boolean },
  onPayload: (payload: RadcoreTelemetryPayload) => void,
): { stop: () => void } | null {
  const bin = findRadcoreBin()
  if (!bin) return null
  const args = [
    "watch",
    "--port",
    String(opts.port),
    "--interval-ms",
    String(opts.intervalMs ?? 1200),
    ...(opts.passive ? ["--passive"] : []),
  ]
  const explicitKey = (opts.apiKey ?? "").trim()
  let child: ChildProcess | null = spawn(bin, args, {
    env: {
      ...process.env,
      RADIANCE_ROOT: PATHS.radianceRoot,
      ...(explicitKey ? { RADIANCE_API_KEY: explicitKey } : {}),
    },
    stdio: ["ignore", "pipe", "ignore"],
  })
  let buf = ""
  child.stdout?.on("data", (chunk: Buffer) => {
    buf += chunk.toString("utf8")
    let nl: number
    while ((nl = buf.indexOf("\n")) !== -1) {
      const line = buf.slice(0, nl).trim()
      buf = buf.slice(nl + 1)
      if (!line.startsWith("{")) continue
      try {
        onPayload(JSON.parse(line) as RadcoreTelemetryPayload)
      } catch {
        // ignore partial JSON line
      }
    }
  })
  return {
    stop: () => {
      try {
        child?.kill("SIGTERM")
      } catch {
        // ignore
      }
      child = null
    },
  }
}

export async function fetchVallumTunnelStatus(): Promise<RadcoreTunnelStatus | null> {
  const bin = findRadcoreBin()
  if (!bin) return null
  try {
    const { stdout } = await execFileAsync(bin, ["tunnel", "status", "--json"], { timeout: 3000 })
    return JSON.parse(stdout) as RadcoreTunnelStatus
  } catch {
    return null
  }
}

export async function allowVallumPeerPin(pin: string): Promise<{ ok: boolean; message: string }> {
  const bin = findRadcoreBin()
  if (!bin) return { ok: false, message: "empyrean-mesh binary not built yet" }
  try {
    const { stdout } = await execFileAsync(bin, ["tunnel", "allow", pin.trim()], { timeout: 3000 })
    return { ok: true, message: stdout.trim() }
  } catch (err) {
    const e = err as { stderr?: string; message?: string }
    return { ok: false, message: (e.stderr || e.message || String(err)).trim() }
  }
}

export function startVallumTunnelServer(opts: {
  listenAddr: string
  targetAddr: string
  allowPins?: string[]
}): { ok: boolean; message: string } {
  const bin = findRadcoreBin()
  if (!bin) return { ok: false, message: "empyrean-mesh binary not built yet" }
  const args = ["tunnel", "serve", "--listen", opts.listenAddr, "--target", opts.targetAddr]
  for (const p of opts.allowPins ?? []) {
    if (p.trim()) args.push("--allow-pin", p.trim())
  }
  const child = spawn(bin, args, { detached: true, stdio: "ignore" })
  child.unref()
  return { ok: true, message: `Started Vallum PQC (0x0007) tunnel on ${opts.listenAddr} -> ${opts.targetAddr}` }
}

export async function stopVallumTunnelDaemon(): Promise<{ ok: boolean; message: string }> {
  const bin = findRadcoreBin()
  if (!bin) return { ok: false, message: "empyrean-mesh binary not found" }
  try {
    const { stdout } = await execFileAsync(bin, ["tunnel", "stop"], { timeout: 3000 })
    return { ok: true, message: stdout.trim() }
  } catch (err) {
    return { ok: false, message: String(err) }
  }
}
