import { existsSync, readFileSync } from "node:fs"
import { resolve } from "node:path"
import { PATHS, type RadTuiUserConfig } from "./config.ts"
import { detectHardwareProfile } from "./fit.ts"
import { discoverRecipes, pollTelemetry } from "./system.ts"

export interface DriverPrompt {
  id: string
  title: string
  summary: string
  aliases: string[]
  prompt: string
}

const PROMPT_META: Record<string, { summary: string; aliases: string[] }> = {
  driver: {
    summary: "Master Empyrean copilot system prompt (mental model, safety rules, all workflows)",
    aliases: ["master", "system", "copilot"],
  },
  setup: {
    summary: "First-time setup, ROCm/IOMMU/memlock audit, harness wiring & LAN/Tailscale pairing",
    aliases: ["init", "rig", "doctor"],
  },
  install: {
    summary: "Discover, pre-flight check fit/physics, download/convert, and onboard a new model",
    aliases: ["add", "onboard", "pull"],
  },
  convert: {
    summary: "Convert HF safetensors or GGUF checkpoints to .rad (recipes, calibration, drafters)",
    aliases: ["rad-convert", "recipe"],
  },
  tune: {
    summary: "Autotune, expand context safely, hill-climb levers, and verify quality",
    aliases: ["hillclimb", "autotune", "optimize"],
  },
  operate: {
    summary: "Inspect live fleet, switch models via choose, diagnose 503/400/OOM, run audits",
    aliases: ["ops", "debug", "troubleshoot"],
  },
}

export function defaultPromptPackPath(): string {
  return resolve(PATHS.appRoot, "..", "docs", "AI-PROMPTS.md")
}

export function parsePromptPack(markdown: string): DriverPrompt[] {
  const lines = markdown.split("\n")
  const prompts: DriverPrompt[] = []
  let currentId = ""
  let currentTitle = ""
  let capturing = false
  let buffer: string[] = []

  for (const line of lines) {
    if (!capturing) {
      const heading = line.match(/^##\s+\d+\.\s+(.+?)\s+\(`([a-z0-9-]+)`\)\s*$/)
      if (heading) {
        currentTitle = heading[1]!.trim()
        currentId = heading[2]!.trim()
        continue
      }
      if (currentId && line.trim() === "````markdown") {
        capturing = true
        buffer = []
      }
      continue
    }

    if (line.trim() === "````") {
      capturing = false
      const meta = PROMPT_META[currentId] ?? { summary: currentTitle, aliases: [] }
      prompts.push({
        id: currentId,
        title: currentTitle,
        summary: meta.summary,
        aliases: meta.aliases,
        prompt: buffer.join("\n").trim(),
      })
      currentId = ""
      currentTitle = ""
      buffer = []
      continue
    }
    buffer.push(line)
  }

  return prompts
}

export function loadDriverPrompts(docPath = defaultPromptPackPath()): DriverPrompt[] {
  if (!existsSync(docPath)) return []
  return parsePromptPack(readFileSync(docPath, "utf8"))
}

export function resolveDriverPrompt(prompts: DriverPrompt[], topic: string): DriverPrompt | null {
  const needle = topic.trim().toLowerCase()
  if (!needle) return null
  return (
    prompts.find((p) => p.id === needle || p.aliases.includes(needle)) ?? null
  )
}

export function formatPromptList(prompts: DriverPrompt[]): string {
  const lines: string[] = [
    "Empyrean AI Driver Prompts (source: docs/AI-PROMPTS.md)",
    "",
    "Usage:",
    "  empyrean prompt <topic> [--live]     Print a ready-to-paste prompt for your AI",
    "  empyrean prompt all [--live]         Print the complete prompt pack",
    "  empyrean prompt --json               Machine-readable catalog + prompt texts",
    "",
    "Topics:",
  ]
  for (const p of prompts) {
    const aliasHint = p.aliases.length > 0 ? ` (aliases: ${p.aliases.join(", ")})` : ""
    lines.push(`  ${p.id.padEnd(10)} ${p.summary}${aliasHint}`)
  }
  lines.push("")
  lines.push("Tip: append --live to attach a live hardware & fleet snapshot (no secrets/keys),")
  lines.push("     or pipe straight to clipboard: empyrean prompt convert --live | wl-copy")
  return lines.join("\n")
}

interface FleetModelRow {
  id?: string
  state?: string
  pinned?: boolean
  max_model_len?: number
  placement?: string
}

async function fetchLiveFleetSummary(port: number): Promise<{ online: boolean; models: FleetModelRow[] }> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 1500)
  try {
    const resp = await fetch(`http://127.0.0.1:${port}/admin/fleet`, { signal: controller.signal })
    if (!resp.ok) return { online: false, models: [] }
    const data = (await resp.json()) as { models?: FleetModelRow[] }
    return { online: true, models: Array.isArray(data.models) ? data.models : [] }
  } catch {
    return { online: false, models: [] }
  } finally {
    clearTimeout(timer)
  }
}

export async function buildLiveSnapshotBlock(cfg: RadTuiUserConfig): Promise<string> {
  const port = cfg.port || 8098
  const [tel, fleet] = await Promise.all([
    pollTelemetry(port, cfg.apiKey, cfg.vallum.binPath, cfg.portlessName, { includeApi: false }).catch(() => undefined),
    fetchLiveFleetSummary(port),
  ])
  const hw = detectHardwareProfile(tel)
  const recipes = discoverRecipes()
  const residents = fleet.models.filter((m) => m.state === "resident")
  const residentLine =
    residents.length > 0
      ? residents.map((m) => `${m.id}${m.pinned ? " (pinned)" : ""}`).join(", ")
      : "none"
  const coldCount = fleet.models.filter((m) => m.state === "cold").length
  const failedIds = fleet.models.filter((m) => m.state === "failed").map((m) => m.id)

  const lines = [
    "",
    "---",
    "### Live Machine Snapshot (attached by `empyrean prompt --live`, zero secrets)",
    `- **GPU**: ${hw.gpuName} (${hw.vramTotalGiB} GiB VRAM total, ${hw.vramFreeGiB} GiB free, backend: ${hw.backend})`,
    `- **Host**: ${hw.cpuCores} CPU threads, ${hw.ramTotalGiB} GiB RAM (${hw.ramFreeGiB} GiB free)`,
    `- **Fleet API**: http://127.0.0.1:${port} (${fleet.online ? "online" : "offline"})`,
    `- **Models**: ${fleet.online ? `${fleet.models.length} configured (${residents.length} resident: ${residentLine}; ${coldCount} cold${failedIds.length ? `; failed: ${failedIds.join(", ")}` : ""})` : "fleet offline"}`,
    `- **Paths**:`,
    `  - \`fleet.yaml\`: \`${PATHS.fleetYaml}\``,
    `  - \`empyrean\` engine bin: \`${PATHS.radianceBin}\` (${existsSync(PATHS.radianceBin) ? "present" : "missing"})`,
    `  - \`rad-convert\`: \`${PATHS.radConvertBin}\` (${existsSync(PATHS.radConvertBin) ? "present" : "missing"})`,
    `  - \`rad-info\`: \`${PATHS.radInfoBin}\` (${existsSync(PATHS.radInfoBin) ? "present" : "missing"})`,
    `  - \`rad-autotune\`: \`${PATHS.radAutotuneBin}\` (${existsSync(PATHS.radAutotuneBin) ? "present" : "missing"})`,
    `  - Stock recipes: \`${PATHS.recipesDir}\` (${recipes.length} recipes)`,
    `  - Default \`.rad\` dir: \`${PATHS.defaultRadOutDir}\``,
  ]
  return lines.join("\n")
}
