import { type ChildProcess, execFile, spawn } from "node:child_process"
import { existsSync, mkdirSync, readdirSync, statfsSync } from "node:fs"
import { basename, dirname, join } from "node:path"
import { promisify } from "node:util"
import { discoverModelRoots, PATHS, type RadTuiUserConfig } from "./config.ts"
import { type RecipeItem, runRadConvert } from "./system.ts"

const execFileAsync = promisify(execFile)

export type HfRepoFormat = "rad" | "hf" | "gguf" | "unknown"

export interface HfSearchHit {
  id: string
  likes: number
  downloads: number
  isRadiance: boolean
  tags: string[]
}

export interface HfRepoInspection {
  repoId: string
  format: HfRepoFormat
  needsConvert: boolean
  gated: boolean
  estimatedBytes: number
  modelType: string
  radFiles: string[]
  ggufFiles: string[]
  safetensorsCount: number
  suggestedFile: string
  suggestedRecipe: string
  formatSummary: string
  compatNote: string
}

export interface HfDownloadPlan {
  inspection: HfRepoInspection
  selectedFile: string
  downloadDir: string
  outputRadPath: string
  recipeName: string
  recipePath: string
  maxCtx: number
  autoConvert: boolean
}

export interface CuratedHfPick {
  id: string
  label: string
  tag: "RAD" | "AUTO-CONVERT"
  hint: string
}

export const CURATED_HF_REPOS: CuratedHfPick[] = [
  {
    id: "StillDeadcode/minicpm5-2b-iq8r",
    label: "StillDeadcode/minicpm5-2b-iq8r",
    tag: "RAD",
    hint: "Ready-to-run .rad (~3.3 GB) · Fast MiniCPM5 2B DSpark",
  },
  {
    id: "davetha/Qwen4-35B-A3B-Radiance-IQ4R-V4-DFlash2",
    label: "davetha/Qwen4-35B-A3B-Radiance-IQ4R-V4-DFlash2",
    tag: "RAD",
    hint: "Pre-built Qwen4 35B IQ4R-V4 + DFlash2 .rad container",
  },
  {
    id: "StillDeadcode/qwen3.8-27b-iq8r-dflash",
    label: "StillDeadcode/qwen3.8-27b-iq8r-dflash",
    tag: "RAD",
    hint: "Official Qwen 3.8 27B IQ8R + DFlash2 .rad",
  },
  {
    id: "gostar77/spark-x2.6-4b-radiance",
    label: "gostar77/spark-x2.6-4b-radiance",
    tag: "RAD",
    hint: "Spark X2.6 4B DSpark pre-built .rad",
  },
  {
    id: "AtomicChat/Qwen4-35B-A3B-Uncensored-GGUF",
    label: "AtomicChat/Qwen4-35B-A3B-Uncensored-GGUF",
    tag: "AUTO-CONVERT",
    hint: "GGUF quant picker -> auto-converts to .rad",
  },
]

function sanitizeSlug(repoId: string): string {
  return repoId.replace(/[^a-zA-Z0-9._-]+/g, "--").replace(/^[-.]+|[-.]+$/g, "").toLowerCase() || "hf-model"
}

export function matchRecipeForHfRepo(
  repoId: string,
  modelType: string,
  architectures: string[],
  format: HfRepoFormat,
  recipes: RecipeItem[],
): { recipe: string; note: string } {
  const hay = `${repoId} ${modelType} ${architectures.join(" ")}`.toLowerCase()
  const has = (needle: string) => recipes.find((r) => r.name.toLowerCase().includes(needle))?.name ?? ""

  if (format === "rad") {
    return { recipe: "", note: "Already in Radiance .rad format — ready to serve without conversion." }
  }
  if (format === "gguf") {
    if (hay.includes("qwen4")) {
      return {
        recipe: "(pack-as-is)",
        note: "GGUF source: will download selected quant and repack into .rad with rad-convert.",
      }
    }
    return {
      recipe: "(pack-as-is)",
      note: "GGUF source: will repack selected .gguf into .rad automatically via rad-convert.",
    }
  }
  if (format === "unknown") {
    return {
      recipe: "(pack-as-is)",
      note: "No .rad, .safetensors, or .gguf files detected in repo listing.",
    }
  }

  if (hay.includes("gemma-4-e4b") || hay.includes("gemma4-e4b") || hay.includes("gemma4n")) {
    return {
      recipe: has("gemma4-e4b-bf16-w4a8.recipe") || "(pack-as-is)",
      note: "HF Safetensors Gemma-4 E4B — auto-converts cleanly with W4A8 recipe.",
    }
  }
  if (hay.includes("gemma-4-31b") || hay.includes("gemma4-31b") || hay.includes("gemma4")) {
    return {
      recipe: has("gemma4") || "(pack-as-is)",
      note: "HF Safetensors Gemma-4 — auto-converts to .rad via rad-convert.",
    }
  }
  if (hay.includes("spark-x2.6") || hay.includes("spark")) {
    return {
      recipe: has("spark-x26-4b-iq8r.recipe") || has("spark") || "(pack-as-is)",
      note: "HF Safetensors Spark — auto-converts with Spark IQ8R recipe.",
    }
  }
  if (hay.includes("lfm3")) {
    return {
      recipe: has("lfm3-1.7b-iq8r.recipe") || has("lfm3") || "(pack-as-is)",
      note: "HF Safetensors LFM3 — auto-converts cleanly with lfm3 IQ8R recipe.",
    }
  }
  if (hay.includes("qwen4") || hay.includes("qwen3_5") || hay.includes("qwen3.8") || hay.includes("qwen3")) {
    if (hay.includes("qwen4")) {
      return {
        recipe: has("qwen4-35b-a3b-iq6r-df2.recipe") || has("qwen4") || "(pack-as-is)",
        note: "HF Safetensors Qwen4 — auto-converts with Radiance IQR/DF2 recipe.",
      }
    }
    if (hay.includes("3.8") || hay.includes("27b")) {
      return {
        recipe: has("q38-27b") || has("qwen3") || "(pack-as-is)",
        note: "HF Safetensors Qwen 3.8 — auto-converts with Radiance recipe.",
      }
    }
  }
  if (hay.includes("minicpm")) {
    return {
      recipe: has("minicpm") || "(pack-as-is)",
      note: "HF Safetensors MiniCPM — auto-converts to .rad via rad-convert.",
    }
  }

  return {
    recipe: "(pack-as-is)",
    note: "HF Safetensors checkpoint — will download and convert to .rad automatically (pick any recipe or pack-as-is).",
  }
}

export function classifyRepoFiles(
  repoId: string,
  siblings: Array<{ rfilename?: string }>,
  config: Record<string, unknown> | null | undefined,
  recipes: RecipeItem[],
  usedStorage = 0,
  gated = false,
): HfRepoInspection {
  const names = siblings.map((s) => s.rfilename || "").filter(Boolean)
  const radFiles = names.filter((n) => n.toLowerCase().endsWith(".rad")).sort()
  const safetensorsFiles = names.filter(
    (n) => n.toLowerCase().endsWith(".safetensors") || n === "model.safetensors.index.json",
  )
  const rootSafetensors = safetensorsFiles.filter((n) => !n.includes("/"))
  const ggufFiles = names
    .filter((n) => n.toLowerCase().endsWith(".gguf") && !basename(n).toLowerCase().startsWith("mmproj"))
    .sort()

  let format: HfRepoFormat = "unknown"
  if (radFiles.length > 0) format = "rad"
  else if (rootSafetensors.length > 0) format = "hf"
  else if (ggufFiles.length > 0) format = "gguf"
  else if (safetensorsFiles.length > 0) format = "hf"

  const cfg = config ?? {}
  const modelType = typeof cfg.model_type === "string" ? cfg.model_type : ""
  const architectures = Array.isArray(cfg.architectures)
    ? cfg.architectures.filter((a): a is string => typeof a === "string")
    : []

  const needsConvert = format === "hf" || format === "gguf"
  let suggestedGguf = ggufFiles[0] ?? ""
  if (format === "gguf") {
    for (const pat of [/iq4/i, /q4_k_m/i, /q4/i, /q6_k/i, /iq3/i, /q8/i]) {
      const m = ggufFiles.find((f) => pat.test(f))
      if (m) {
        suggestedGguf = m
        break
      }
    }
  }
  const suggestedFile = format === "rad" ? radFiles[0] ?? "" : format === "gguf" ? suggestedGguf : ""

  const matched = matchRecipeForHfRepo(repoId, modelType, architectures, format, recipes)

  const formatSummary =
    format === "rad"
      ? `Already Radiance .rad (${radFiles.length} file${radFiles.length === 1 ? "" : "s"}) — skips conversion`
      : format === "hf"
        ? `Hugging Face Safetensors (${safetensorsFiles.length} file${safetensorsFiles.length === 1 ? "" : "s"}) — auto-converts to .rad`
        : format === "gguf"
          ? `GGUF weights (${ggufFiles.length} quant file${ggufFiles.length === 1 ? "" : "s"}) — auto-converts to .rad`
          : "Unknown format (no .rad, .safetensors, or .gguf files listed)"

  return {
    repoId,
    format,
    needsConvert,
    gated,
    estimatedBytes: typeof usedStorage === "number" && Number.isFinite(usedStorage) ? usedStorage : 0,
    modelType: modelType || format,
    radFiles,
    ggufFiles,
    safetensorsCount: safetensorsFiles.length,
    suggestedFile,
    suggestedRecipe: matched.recipe,
    formatSummary,
    compatNote: matched.note,
  }
}

export function buildDownloadPlan(
  inspection: HfRepoInspection,
  opts: {
    selectedFile?: string
    destRoot?: string
    recipeName?: string
    maxCtx?: number
    autoConvert?: boolean
  },
  recipes: RecipeItem[],
): HfDownloadPlan {
  const selectedFile =
    opts.selectedFile ||
    inspection.suggestedFile ||
    (inspection.format === "rad" ? inspection.radFiles[0] ?? "" : inspection.ggufFiles[0] ?? "")

  const baseRoot = opts.destRoot || PATHS.defaultHfDownloadDir
  const slug = sanitizeSlug(inspection.repoId)
  const downloadDir =
    inspection.format === "rad"
      ? PATHS.defaultRadOutDir
      : join(baseRoot, slug)

  const recipeName = opts.recipeName ?? inspection.suggestedRecipe ?? "(pack-as-is)"
  const matchedRecipe = recipes.find((r) => r.name === recipeName)
  const recipePath = matchedRecipe?.path ?? ""

  let outStem = slug.split("--").pop() || slug
  if (inspection.format === "rad" && selectedFile) {
    outStem = basename(selectedFile, ".rad")
  } else if (inspection.format === "gguf" && selectedFile) {
    outStem = basename(selectedFile).replace(/\.gguf$/i, "").toLowerCase().replace(/[^a-z0-9._-]+/g, "-")
  } else if (recipeName && recipeName !== "(pack-as-is)") {
    const tag = recipeName.replace(/\.recipe$/i, "")
    outStem = tag
  }

  const outputRadPath =
    inspection.format === "rad" && selectedFile
      ? join(PATHS.defaultRadOutDir, basename(selectedFile))
      : join(PATHS.defaultRadOutDir, `${outStem}.rad`)

  return {
    inspection,
    selectedFile,
    downloadDir,
    outputRadPath,
    recipeName: recipeName || "(pack-as-is)",
    recipePath,
    maxCtx: opts.maxCtx && opts.maxCtx > 0 ? opts.maxCtx : 65536,
    autoConvert: inspection.needsConvert ? (opts.autoConvert ?? true) : false,
  }
}

export function buildHfDownloadArgs(plan: HfDownloadPlan, dryRun = false): string[] {
  const args = ["download", plan.inspection.repoId]
  if (plan.selectedFile && (plan.inspection.format === "rad" || plan.inspection.format === "gguf")) {
    args.push(plan.selectedFile)
  } else if (plan.inspection.format === "hf") {
    args.push(
      "--exclude",
      "*.bin",
      "--exclude",
      "*.onnx",
      "--exclude",
      "*.gguf",
      "--exclude",
      "*.msgpack",
      "--exclude",
      "*.h5",
    )
  }
  args.push("--local-dir", plan.downloadDir)
  if (dryRun) {
    args.push("--dry-run")
  }
  return args
}

export async function checkHfCli(): Promise<{ installed: boolean; user: string; freeBytes: number | null }> {
  let installed = false
  try {
    await execFileAsync("which", [PATHS.hfBin], { timeout: 600 })
    installed = true
  } catch {
    installed = false
  }

  let user = ""
  if (installed) {
    try {
      const { stdout } = await execFileAsync(PATHS.hfBin, ["auth", "whoami"], { timeout: 2500 })
      const m = stdout.match(/user=([^\s]+)/)
      user = m?.[1] ?? stdout.trim().split(/\s+/)[0] ?? ""
    } catch {
      user = ""
    }
  }

  let freeBytes: number | null = null
  try {
    const target = existsSync(PATHS.defaultRadOutDir)
      ? PATHS.defaultRadOutDir
      : existsSync(dirname(PATHS.defaultRadOutDir))
        ? dirname(PATHS.defaultRadOutDir)
        : discoverModelRoots()[0] ?? ""
    if (target && existsSync(target)) {
      const st = statfsSync(target)
      freeBytes = Number(st.bavail) * Number(st.bsize)
    }
  } catch {
    freeBytes = null
  }

  return { installed, user, freeBytes }
}

export async function searchHfModels(query: string, limit = 12): Promise<HfSearchHit[]> {
  const trimmed = query.trim()
  const args = ["models", "ls", "--sort", "downloads", "--limit", String(limit), "--json"]
  if (trimmed) {
    args.splice(2, 0, "--search", trimmed)
  }
  const { stdout } = await execFileAsync(PATHS.hfBin, args, { timeout: 12000 })
  const rows = JSON.parse(stdout) as Array<{
    id?: string
    likes?: number
    downloads?: number
    library_name?: string
    tags?: string[]
  }>
  return (rows ?? [])
    .filter((r) => typeof r.id === "string" && r.id.length > 0)
    .map((r) => {
      const tags = Array.isArray(r.tags) ? r.tags : []
      const isRadiance =
        r.library_name === "radiance" ||
        tags.includes("radiance") ||
        (r.id ?? "").toLowerCase().includes("radiance") ||
        (r.id ?? "").toLowerCase().includes("iqr") ||
        (r.id ?? "").toLowerCase().includes("iq8r")
      return {
        id: r.id!,
        likes: typeof r.likes === "number" ? r.likes : 0,
        downloads: typeof r.downloads === "number" ? r.downloads : 0,
        isRadiance,
        tags,
      }
    })
}

export async function inspectHfRepo(repoId: string, recipes: RecipeItem[]): Promise<HfRepoInspection> {
  const cleanId = repoId.trim()
  const { stdout } = await execFileAsync(
    PATHS.hfBin,
    ["models", "info", cleanId, "--expand", "siblings,config,usedStorage,gated", "--json"],
    { timeout: 12000 },
  )
  const raw = JSON.parse(stdout) as {
    id?: string
    siblings?: Array<{ rfilename?: string }>
    config?: Record<string, unknown>
    used_storage?: number
    usedStorage?: number
    gated?: boolean | string
  }
  return classifyRepoFiles(
    raw.id || cleanId,
    Array.isArray(raw.siblings) ? raw.siblings : [],
    raw.config ?? {},
    recipes,
    raw.used_storage ?? raw.usedStorage ?? 0,
    Boolean(raw.gated),
  )
}

function findDownloadedRadFile(dir: string, preferredRel: string): string {
  if (preferredRel) {
    const exact = join(dir, preferredRel)
    if (existsSync(exact)) return exact
    const base = join(dir, basename(preferredRel))
    if (existsSync(base)) return base
  }
  try {
    for (const entry of readdirSync(dir)) {
      if (entry.toLowerCase().endsWith(".rad")) return join(dir, entry)
    }
  } catch {
    // ignore
  }
  return ""
}

export function runDownloadAndAutoConvert(
  plan: HfDownloadPlan,
  hooks: {
    dryRun?: boolean
    cfg?: RadTuiUserConfig
    onPhase: (phase: string) => void
    onOutput: (line: string) => void
    onDone: (result: {
      ok: boolean
      finalRadPath: string
      converted: boolean
      code: number
      message: string
    }) => void
  },
): { cancel: () => void } {
  let cancelled = false
  let activeChild: ChildProcess | null = null

  if (!hooks.dryRun) {
    try {
      mkdirSync(plan.downloadDir, { recursive: true })
      mkdirSync(PATHS.defaultRadOutDir, { recursive: true })
    } catch (err) {
      hooks.onDone({
        ok: false,
        finalRadPath: "",
        converted: false,
        code: 1,
        message: `Cannot prepare download folder: ${String(err)}`,
      })
      return { cancel: () => {} }
    }
  }

  const hfArgs = buildHfDownloadArgs(plan, Boolean(hooks.dryRun))
  hooks.onPhase(hooks.dryRun ? "Dry-run via hf CLI..." : `Downloading ${plan.inspection.repoId} via hf CLI...`)
  hooks.onOutput(`$ hf ${hfArgs.join(" ")}`)

  const hfChild = spawn(PATHS.hfBin, hfArgs, { stdio: ["ignore", "pipe", "pipe"] })
  activeChild = hfChild
  const pump = (buf: Buffer) => {
    for (const line of buf.toString("utf8").split(/\r?\n/)) {
      if (line.trim()) hooks.onOutput(line)
    }
  }
  hfChild.stdout?.on("data", pump)
  hfChild.stderr?.on("data", pump)

  hfChild.on("error", (err) => {
    activeChild = null
    hooks.onDone({
      ok: false,
      finalRadPath: "",
      converted: false,
      code: 1,
      message: `hf CLI failed to start: ${String(err)}`,
    })
  })

  hfChild.on("close", (code) => {
    const rc = code ?? 1
    if (cancelled) {
      activeChild = null
      hooks.onDone({ ok: false, finalRadPath: "", converted: false, code: 130, message: "Download cancelled." })
      return
    }
    if (rc !== 0) {
      activeChild = null
      hooks.onDone({
        ok: false,
        finalRadPath: "",
        converted: false,
        code: rc,
        message: `hf download exited with code ${rc}`,
      })
      return
    }
    if (hooks.dryRun) {
      activeChild = null
      const msg = plan.inspection.format === "rad"
        ? `Dry-run OK: repo already ships .rad -> no conversion needed (would save to ${plan.outputRadPath})`
        : plan.autoConvert
          ? `Dry-run OK: ${plan.inspection.format.toUpperCase()} detected -> would auto-convert to ${plan.outputRadPath} (${plan.recipeName})`
          : `Dry-run OK: would download to ${plan.downloadDir} (auto-convert disabled)`
      hooks.onDone({
        ok: true,
        finalRadPath: plan.outputRadPath,
        converted: false,
        code: 0,
        message: msg,
      })
      return
    }

    // Already .rad -> verify with rad-info and finish immediately
    if (plan.inspection.format === "rad") {
      const foundRad = findDownloadedRadFile(plan.downloadDir, plan.selectedFile) || plan.outputRadPath
      hooks.onPhase("Verifying .rad container...")
      void execFileAsync(PATHS.radInfoBin, [foundRad], {
        env: { ...process.env, RADIANCE_HOME: PATHS.radianceHome },
        timeout: 15000,
      })
        .then(({ stdout }) => {
          hooks.onOutput("=== rad-info verification ===")
          for (const l of stdout.split("\n").slice(0, 14)) {
            if (l.trim()) hooks.onOutput(l)
          }
        })
        .catch((err) => {
          hooks.onOutput(`rad-info check warning: ${String(err)}`)
        })
        .finally(() => {
          activeChild = null
          hooks.onDone({
            ok: true,
            finalRadPath: foundRad,
            converted: false,
            code: 0,
            message: `Already Radiance (.rad) — ready to serve: ${basename(foundRad)}`,
          })
        })
      return
    }

    if (!plan.autoConvert) {
      activeChild = null
      hooks.onDone({
        ok: true,
        finalRadPath: "",
        converted: false,
        code: 0,
        message: `Downloaded raw ${plan.inspection.format.toUpperCase()} model to ${plan.downloadDir} (convert anytime in Convert tab).`,
      })
      return
    }

    const convertSourcePath =
      plan.inspection.format === "gguf" && plan.selectedFile
        ? join(plan.downloadDir, plan.selectedFile)
        : plan.downloadDir

    if (!existsSync(convertSourcePath)) {
      activeChild = null
      hooks.onDone({
        ok: false,
        finalRadPath: "",
        converted: false,
        code: 1,
        message: `Downloaded source missing at ${convertSourcePath}`,
      })
      return
    }

    hooks.onPhase(`Auto-converting to .rad (${plan.recipeName})...`)
    hooks.onOutput(`=== Auto-converting ${basename(convertSourcePath)} -> ${plan.outputRadPath} ===`)
    const convChild = runRadConvert(
      {
        sourcePath: convertSourcePath,
        outputPath: plan.outputRadPath,
        recipePath: plan.recipePath,
        maxCtx: plan.maxCtx,
      },
      (line) => hooks.onOutput(line),
      (convCode) => {
        activeChild = null
        if (cancelled) {
          hooks.onDone({ ok: false, finalRadPath: "", converted: false, code: 130, message: "Conversion cancelled." })
          return
        }
        hooks.onDone({
          ok: convCode === 0,
          finalRadPath: convCode === 0 ? plan.outputRadPath : "",
          converted: convCode === 0,
          code: convCode,
          message:
            convCode === 0
              ? `Downloaded & auto-converted to .rad — ready to serve: ${basename(plan.outputRadPath)}`
              : `Auto-conversion failed (exit ${convCode}); raw files kept at ${plan.downloadDir}`,
        })
      },
    )
    activeChild = convChild
  })

  return {
    cancel: () => {
      cancelled = true
      try {
        activeChild?.kill("SIGTERM")
      } catch {
        // ignore
      }
    },
  }
}
