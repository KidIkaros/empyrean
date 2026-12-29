import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { homedir, userInfo } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

export type BindMode = "localhost" | "tailnet" | "lan"
export type VallumMode = "tailnet-direct" | "vallum-offer" | "vallum-join" | "vallum-lan"
export type TelemetryMode = "passive" | "normal" | "debug"

const APP_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..")
/* radiance-bench is workspace-level measurement data, not repo content: it sat
 * beside the scattered checkouts and sits beside the monorepo now. walk up from
 * the app root — depth is a layout detail the data should never care about. */
function resolveBenchDir(): string {
  let dir = resolve(APP_ROOT)
  for (let i = 0; i < 5; i++) {
    const candidate = join(dir, "radiance-bench")
    if (existsSync(candidate)) return candidate
    const parent = resolve(dir, "..")
    if (parent === dir) break
    dir = parent
  }
  return resolve(APP_ROOT, "..", "radiance-bench") // absent everywhere — legacy default, reads as empty
}

/* the engine is the tui's sibling in every supported layout: engine/ in the
 * consolidated empyrean monorepo, radiance/ in the legacy scattered checkouts.
 * prefer the monorepo name when both exist; neither existing is the same
 * absence the legacy behavior produced. */
const RADIANCE_ROOT = process.env.RADIANCE_ROOT
  || (existsSync(resolve(APP_ROOT, "..", "engine"))
    ? resolve(APP_ROOT, "..", "engine")
    : resolve(APP_ROOT, "..", "radiance"))

export function discoverModelRoots(): string[] {
  const roots: string[] = []
  const seen = new Set<string>()
  const add = (dir: string) => {
    if (!dir || seen.has(dir)) return
    if (existsSync(dir)) {
      seen.add(dir)
      roots.push(dir)
    }
  }

  if (process.env.RADIANCE_MODEL_DIRS) {
    for (const part of process.env.RADIANCE_MODEL_DIRS.split(":")) {
      add(part.trim())
    }
  }
  if (process.env.RADIANCE_RAD_DIR) {
    add(dirname(process.env.RADIANCE_RAD_DIR.trim()))
  }

  // Scan mounted external volumes under /mnt/* and /media/<user>/*
  try {
    if (existsSync("/mnt")) {
      for (const entry of readdirSync("/mnt")) {
        add(join("/mnt", entry))
      }
    }
  } catch {
    // ignore
  }

  const user = userInfo().username
  const mediaBase = join("/media", user)
  try {
    if (existsSync(mediaBase)) {
      for (const entry of readdirSync(mediaBase)) {
        const vol = join(mediaBase, entry)
        const arkLlm = join(vol, "ark", "llm")
        if (existsSync(arkLlm)) add(arkLlm)
        else add(vol)
      }
    }
  } catch {
    // ignore
  }

  add(join(homedir(), "models"))
  return roots
}

export function resolveDefaultRadDir(): string {
  if (process.env.RADIANCE_RAD_DIR?.trim()) {
    return process.env.RADIANCE_RAD_DIR.trim()
  }
  for (const root of discoverModelRoots()) {
    const candidate = join(root, "radiance-rad")
    if (existsSync(candidate)) return candidate
    const parentCandidate = join(dirname(root), "radiance-rad")
    if (existsSync(parentCandidate)) return parentCandidate
  }
  const firstRoot = discoverModelRoots()[0]
  return firstRoot ? join(firstRoot, "radiance-rad") : join(homedir(), "models", "radiance-rad")
}

export function resolveDefaultHfDir(): string {
  if (process.env.RADIANCE_HF_DIR?.trim()) {
    return process.env.RADIANCE_HF_DIR.trim()
  }
  const radDir = resolveDefaultRadDir()
  return join(dirname(radDir), "hf-downloads")
}

export interface VallumSettings {
  enabled: boolean
  binPath: string
  mode: VallumMode
  suite: string
  rendezvousAddr: string
  advertiseAddr: string
  phrase: string
}

export interface RadTuiUserConfig {
  bindMode: BindMode
  port: number
  tailscaleHttpsPort: number
  apiKey: string
  ctxOverride: number | null
  kvOverride: "" | "i8" | "i4r" | "bf16"
  genUiEnabled: boolean
  telemetryMode: TelemetryMode
  portlessName: string
  omhProfileDir: string
  hfDownloadDir: string
  autoConvertDownloads: boolean
  autoTuneDownloads: boolean
  /** agent control socket posture: "full" allows automation to act (the user's own
   * agents drive the app through it), "readonly" permits snapshots but denies acts,
   * "off" never opens the socket. Same-user processes are already inside the trust
   * boundary, so this is visibility + hardening, not a primary defense. */
  agentAccess: "full" | "readonly" | "off"
  vallum: VallumSettings
}

export const PATHS = {
  appRoot: APP_ROOT,
  radianceRoot: RADIANCE_ROOT,
  radcoreBin: existsSync(join(APP_ROOT, "radcore", "target", "release", "empyrean-mesh"))
    ? join(APP_ROOT, "radcore", "target", "release", "empyrean-mesh")
    : existsSync(join(homedir(), ".local", "bin", "empyrean-mesh"))
      ? join(homedir(), ".local", "bin", "empyrean-mesh")
      : "empyrean-mesh",
  serveScript: process.env.RADTUI_SERVE_SCRIPT || join(RADIANCE_ROOT, "scripts", "rx9060xt-serve.sh"),
  systemctlBin: process.env.RADTUI_SYSTEMCTL || "systemctl",
  fleetUnit: process.env.RADTUI_FLEET_UNIT || "empyrean-fleet.service",
  radianceBin: join(RADIANCE_ROOT, "build", "bin", "empyrean"),
  radConvertBin: process.env.RADTUI_RAD_CONVERT_BIN || join(RADIANCE_ROOT, "build", "bin", "rad-convert"),
  radInfoBin: process.env.RADTUI_RAD_INFO_BIN || join(RADIANCE_ROOT, "build", "bin", "rad-info"),
  radTuneBin: join(RADIANCE_ROOT, "build", "bin", "rad-tune"),
  radAutotuneBin: process.env.RADTUI_AUTOTUNE_BIN || join(RADIANCE_ROOT, "build", "bin", "rad-autotune"),
  radianceHome: process.env.RADIANCE_HOME || join(RADIANCE_ROOT, "build", "radiance_home"),
  deployDir: join(RADIANCE_ROOT, "deploy", "rx9060xt"),
  /* The operator's own fleet config wins; the checked-in deploy sample is the fallback
   * for a fresh clone. Reading the sample first showed every other machine the author's
   * /home/mo fleet (upstream report: "empyrean models shows the repository author's models"). */
  fleetYaml:
    process.env.RADTUI_FLEET_YAML ||
    (existsSync(join(homedir(), ".config", "empyrean", "fleet.yaml"))
      ? join(homedir(), ".config", "empyrean", "fleet.yaml")
      : join(RADIANCE_ROOT, "deploy", "rx9060xt", "fleet.yaml")),
  recipesDir: join(RADIANCE_ROOT, "data", "recipes"),
  benchDir: resolveBenchDir(),
  benchSummary: process.env.RADIANCE_BENCH_SUMMARY || join(resolveBenchDir(), "omh-quality-summary.json"),
  radianceLog: process.env.RADTUI_RADIANCE_LOG || "/tmp/rx9060xt-radiance.log",
  pidFile: process.env.RADTUI_PID_FILE || "/tmp/rx9060xt-radiance.pid",
  metaFile: process.env.RADTUI_META_FILE || "/tmp/rx9060xt-radiance.meta",
  defaultRadOutDir: resolveDefaultRadDir(),
  defaultHfDownloadDir: resolveDefaultHfDir(),
  omhProfileDir: join(homedir(), ".hermes", "profiles", "omh-tui"),
  hermesHomeDefault: join(homedir(), ".hermes"),
  hfBin: process.env.RADTUI_HF_BIN || "hf",
  portlessBin: join(APP_ROOT, "node_modules", ".bin", "portless"),
  nativeBin: join(APP_ROOT, "dist", "empyrean-tui"),
  userConfigDir: join(homedir(), ".config", "empyrean-tui"),
  userConfigFile: join(homedir(), ".config", "empyrean-tui", "config.json"),
  envFile: join(homedir(), ".config", "empyrean-tui", "env"),
  radianceFleetEnvFile: process.env.RADTUI_FLEET_ENV_FILE || join(homedir(), ".config", "empyrean", "fleet.env"),
  empyreanFleetEnvFile: process.env.RADTUI_EMPYREAN_FLEET_ENV_FILE || join(homedir(), ".config", "empyrean", "fleet.env"),
  systemdUserDir: process.env.RADTUI_SYSTEMD_USER_DIR || join(homedir(), ".config", "systemd", "user"),
} as const

export function readEnvFileValue(path: string, key: string): string {
  try {
    if (!existsSync(path)) return ""
    for (const rawLine of readFileSync(path, "utf8").split("\n")) {
      let line = rawLine.trim()
      if (!line || line.startsWith("#")) continue
      if (line.startsWith("export ")) line = line.slice(7).trimStart()
      const eq = line.indexOf("=")
      if (eq <= 0 || line.slice(0, eq).trim() !== key) continue
      let value = line.slice(eq + 1).trim()
      if (value.length >= 2) {
        const quote = value[0]
        if ((quote === "\"" || quote === "'") && value.endsWith(quote)) {
          value = value.slice(1, -1)
        }
      }
      return value.trim()
    }
  } catch {
  }
  return ""
}

export interface RadianceApiKeyResolution {
  key: string
  source: "configured" | "process-env" | "fleet-env" | "radtui-env" | "none"
  path: string
}

export function resolveRadianceApiKeyDetail(
  configured = "",
  env: NodeJS.ProcessEnv = process.env,
  files: string[] = [PATHS.empyreanFleetEnvFile, PATHS.radianceFleetEnvFile, PATHS.envFile],
): RadianceApiKeyResolution {
  const explicit = configured.trim()
  if (explicit) return { key: explicit, source: "configured", path: PATHS.userConfigFile }
  /* the rebrand dual-read, same rule as the engine's rad_env shim: EMPYREAN_ wins where set */
  const fromProcess = (env.EMPYREAN_API_KEY ?? env.RADIANCE_API_KEY ?? "").trim()
  if (fromProcess) return { key: fromProcess, source: "process-env", path: env.EMPYREAN_API_KEY ? "EMPYREAN_API_KEY" : "RADIANCE_API_KEY" }
  for (const path of files) {
    const fromFile = (readEnvFileValue(path, "EMPYREAN_API_KEY") || readEnvFileValue(path, "RADIANCE_API_KEY")).trim()
    if (fromFile) {
      return {
        key: fromFile,
        source: path === PATHS.empyreanFleetEnvFile || path === PATHS.radianceFleetEnvFile ? "fleet-env" : "radtui-env",
        path,
      }
    }
  }
  return { key: "", source: "none", path: "" }
}

export function resolveRadianceApiKey(
  configured = "",
  env: NodeJS.ProcessEnv = process.env,
  files: string[] = [PATHS.empyreanFleetEnvFile, PATHS.radianceFleetEnvFile, PATHS.envFile],
): string {
  return resolveRadianceApiKeyDetail(configured, env, files).key
}

export function telemetryModeTimings(mode: TelemetryMode): { watcherIntervalMs: number | null; fallbackIntervalMs: number } {
  if (mode === "passive") return { watcherIntervalMs: 5000, fallbackIntervalMs: 5000 }
  if (mode === "debug") return { watcherIntervalMs: 1200, fallbackIntervalMs: 1500 }
  return { watcherIntervalMs: 5000, fallbackIntervalMs: 5000 }
}

export const DEFAULT_USER_CONFIG: RadTuiUserConfig = {
  bindMode: "localhost",
  port: 8098,
  tailscaleHttpsPort: 8443,
  apiKey: "",
  ctxOverride: 65536,
  kvOverride: "",
  genUiEnabled: true,
  telemetryMode: "normal",
  portlessName: "empyrean",
  omhProfileDir: join(homedir(), ".hermes", "profiles", "omh-tui"),
  hfDownloadDir: PATHS.defaultHfDownloadDir,
  autoConvertDownloads: true,
  autoTuneDownloads: true,
  agentAccess: "full",
  vallum: {
    enabled: false,
    binPath: "vallum-demo",
    mode: "vallum-lan",
    suite: "0x0007 (PostLatticeDecaf448Dual)",
    rendezvousAddr: "",
    advertiseAddr: "",
    phrase: "",
  },
}

export function loadUserConfig(): RadTuiUserConfig {
  try {
    if (!existsSync(PATHS.userConfigFile)) {
      return structuredClone(DEFAULT_USER_CONFIG)
    }
    const raw = JSON.parse(readFileSync(PATHS.userConfigFile, "utf8")) as Partial<RadTuiUserConfig>
    const merged: RadTuiUserConfig = {
      ...DEFAULT_USER_CONFIG,
      ...raw,
      vallum: {
        ...DEFAULT_USER_CONFIG.vallum,
        ...(raw.vallum ?? {}),
      },
    }
    if (!["passive", "normal", "debug"].includes(merged.telemetryMode)) merged.telemetryMode = "normal"
    return merged
  } catch {
    return structuredClone(DEFAULT_USER_CONFIG)
  }
}

export function saveUserConfig(cfg: RadTuiUserConfig): void {
  mkdirSync(PATHS.userConfigDir, { recursive: true })
  writeFileSync(PATHS.userConfigFile, JSON.stringify(cfg, null, 2) + "\n", "utf8")
}
