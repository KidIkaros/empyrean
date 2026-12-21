import { type ChildProcess, execFile, spawn } from "node:child_process"
import { existsSync, mkdirSync, readdirSync, statfsSync } from "node:fs"
import { basename, dirname, join } from "node:path"
import { promisify } from "node:util"
import { discoverModelRoots, PATHS, type RadTuiUserConfig } from "./config.ts"
import { type RecipeItem, runRadAutotune, runRadConvert, verifyRadContainer } from "./system.ts"

const execFileAsync = promisify(execFile)

export type HfRepoFormat = "rad" | "hf" | "gguf" | "unknown"
export type HfFeedTab = "empyrean" | "gguf" | "trending"

export interface HfSearchHit {
  id: string
  likes: number
  downloads: number
  isRadiance: boolean
  tags: string[]
  formatHint?: "rad" | "gguf" | "hf"
}

export interface HfRepoInspection {
  repoId: string
  format: HfRepoFormat
  needsConvert: boolean
  convertSupported: boolean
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
  setFlags: string[]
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
    id: "StillDeadcode/qwen3.8-27b-iqr-v4",
    label: "StillDeadcode/qwen3.8-27b-iqr-v4",
    tag: "RAD",
    hint: "Official Qwen 3.8 27B IQR-V4 pre-built .rad",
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
  quantMethod = "",
): { recipe: string; note: string; convertSupported: boolean } {
  const hay = `${repoId} ${modelType} ${architectures.join(" ")}`.toLowerCase()
  const usable = (r: RecipeItem) =>
    !(r.requiresCalib && !process.env.CALIB?.trim()) && !r.requiresImatrix
  const has = (needle: string) => recipes.find((r) => usable(r) && r.name.toLowerCase().includes(needle))?.name ?? ""

  if (format === "rad") {
    return { recipe: "", note: "Already in Empyrean .rad format — ready to serve without conversion.", convertSupported: true }
  }
  if (format === "gguf") {
    if (hay.includes("hy-memory") || hay.includes("hy_memory")) {
      return {
        recipe: has("hy-memory-30b-a3b-gguf-q4k-to-w4.recipe") || "(pack-as-is)",
        note: "Hy-Memory Q4_K GGUF converts cleanly via hy-memory-30b-a3b-gguf-q4k-to-w4.recipe.",
        convertSupported: true,
      }
    }
    if (hay.includes("ling-3.0") || hay.includes("ling3")) {
      return {
        recipe: has("ling-3.0-tiny-bf16-gguf.recipe") || "(pack-as-is)",
        note: "Ling-3.0 GGUF converts cleanly with ling-3.0-tiny recipe.",
        convertSupported: true,
      }
    }
    return {
      recipe: "(pack-as-is)",
      note: "GGUF repos are usually NOT convertible to .rad (Empyrean serves pre-built .rad or Hugging Face BF16 weights). Download raw for rxinfer/llama.cpp.",
      convertSupported: false,
    }
  }
  if (format === "unknown") {
    return {
      recipe: "(pack-as-is)",
      note: "No .rad, .safetensors, or .gguf files detected in repo listing.",
      convertSupported: false,
    }
  }

  if (quantMethod === "bitsandbytes" || hay.includes("bnb-4bit") || hay.includes("bitsandbytes")) {
    return {
      recipe: "(pack-as-is)",
      note: "BitsAndBytes HF quant is not supported by Empyrean — pick unquantised BF16 HF weights or a pre-built .rad.",
      convertSupported: false,
    }
  }

  if (hay.includes("gemma-4-e4b") || hay.includes("gemma4-e4b") || hay.includes("gemma4n")) {
    return {
      recipe: has("gemma4-e4b-bf16-w4a8.recipe") || "(pack-as-is)",
      note: "HF Safetensors Gemma-4 E4B — auto-converts cleanly with W4A8 recipe.",
      convertSupported: true,
    }
  }
  if (hay.includes("gemma-4-31b") || hay.includes("gemma4-31b") || hay.includes("gemma4")) {
    return {
      recipe: has("gemma4") || "(pack-as-is)",
      note: "HF Safetensors Gemma-4 — auto-converts to .rad via rad-convert.",
      convertSupported: true,
    }
  }
  if (hay.includes("spark-x2.6") || hay.includes("spark")) {
    const rec = has("spark-x26-4b-iq8r.recipe") || "(pack-as-is)"
    return {
      recipe: rec,
      note:
        rec === "(pack-as-is)"
          ? "HF Safetensors Spark — packs cleanly as BF16 (.rad) without requiring $CALIB."
          : "HF Safetensors Spark — auto-converts with Spark IQ8R recipe.",
      convertSupported: true,
    }
  }
  if (hay.includes("lfm3") || hay.includes("lfm-3")) {
    return {
      recipe: has("lfm3-1.7b-iq8r.recipe") || "(pack-as-is)",
      note: "HF Safetensors LFM3 — auto-converts cleanly to .rad.",
      convertSupported: true,
    }
  }
  if (hay.includes("qwen4") || hay.includes("qwen3_5") || hay.includes("qwen3.8") || hay.includes("qwen3")) {
    if (hay.includes("qwen4")) {
      return {
        recipe: has("qwen4-35b-a3b-iq6r-df2.recipe") || has("qwen4") || "(pack-as-is)",
        note: "HF Safetensors Qwen4 — auto-converts with Empyrean IQR/DF2 recipe.",
        convertSupported: true,
      }
    }
    if (hay.includes("3.8") || hay.includes("27b")) {
      return {
        recipe: has("q38-27b") || has("qwen3") || "(pack-as-is)",
        note: "HF Safetensors Qwen 3.8 — auto-converts with Empyrean recipe.",
        convertSupported: true,
      }
    }
  }
  if (hay.includes("minicpm")) {
    return {
      recipe: has("minicpm") || "(pack-as-is)",
      note: "HF Safetensors MiniCPM — auto-converts to .rad via rad-convert.",
      convertSupported: true,
    }
  }

  return {
    recipe: "(pack-as-is)",
    note: "HF Safetensors checkpoint — will download and pack to .rad (or pick a matching recipe).",
    convertSupported: true,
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
  const quantCfg = cfg.quantization_config as { quant_method?: string } | undefined
  const quantMethod = typeof quantCfg?.quant_method === "string" ? quantCfg.quant_method.toLowerCase() : ""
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

  const matched = matchRecipeForHfRepo(repoId, modelType, architectures, format, recipes, quantMethod)

  const formatSummary =
    format === "rad"
      ? `Already Empyrean .rad (${radFiles.length} file${radFiles.length === 1 ? "" : "s"}) — skips conversion`
      : format === "hf"
        ? `Hugging Face Safetensors (${safetensorsFiles.length} file${safetensorsFiles.length === 1 ? "" : "s"}) — ${matched.convertSupported ? "auto-converts to .rad" : "not directly convertible"}`
        : format === "gguf"
          ? `GGUF weights (${ggufFiles.length} quant file${ggufFiles.length === 1 ? "" : "s"}) — ${matched.convertSupported ? "convertible to .rad" : "raw GGUF (usually not convertible to .rad)"}`
          : "Unknown format (no .rad, .safetensors, or .gguf files listed)"

  return {
    repoId,
    format,
    needsConvert,
    convertSupported: matched.convertSupported,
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
    setFlags: matchedRecipe?.requiredSetFlags ?? [],
    maxCtx: opts.maxCtx && opts.maxCtx > 0 ? opts.maxCtx : 65536,
    autoConvert: inspection.needsConvert ? (opts.autoConvert ?? inspection.convertSupported) : false,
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

export function mapHubRows(
  rows: Array<{
    id?: string
    modelId?: string
    likes?: number
    downloads?: number
    library_name?: string
    tags?: string[]
  }>,
): HfSearchHit[] {
  return (rows ?? [])
    .filter((r) => typeof (r.id ?? r.modelId) === "string" && (r.id ?? r.modelId)!.length > 0)
    .map((r) => {
      const id = (r.id ?? r.modelId)!
      const tags = Array.isArray(r.tags) ? r.tags : []
      const low = id.toLowerCase()
      const isRadiance =
        r.library_name === "empyrean" ||
        tags.includes("empyrean") ||
        low.includes("empyrean") ||
        low.includes("iqr") ||
        low.includes("iq8r") ||
        low.includes("iq6r") ||
        low.includes("exl3")
      const isGguf = !isRadiance && (tags.includes("gguf") || low.includes("gguf"))
      return {
        id,
        likes: typeof r.likes === "number" ? r.likes : 0,
        downloads: typeof r.downloads === "number" ? r.downloads : 0,
        isRadiance,
        tags,
        formatHint: isRadiance ? "rad" : isGguf ? "gguf" : "hf",
      }
    })
}

async function queryHfHubApi(params: Record<string, string>): Promise<HfSearchHit[]> {
  const qs = new URLSearchParams(params)
  const resp = await fetch(`https://huggingface.co/api/models?${qs.toString()}`, {
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(8000),
  })
  if (!resp.ok) {
    throw new Error(`HF Hub HTTP ${resp.status}`)
  }
  const rows = (await resp.json()) as Array<{
    id?: string
    modelId?: string
    likes?: number
    downloads?: number
    library_name?: string
    tags?: string[]
  }>
  return mapHubRows(rows)
}

export async function fetchDynamicHfFeed(tab: HfFeedTab, limit = 18): Promise<HfSearchHit[]> {
  const lim = String(Math.max(5, Math.min(40, limit)))
  try {
    if (tab === "empyrean") {
      const rows = await queryHfHubApi({ search: "radiance", sort: "lastModified", direction: "-1", limit: lim })
      if (rows.length > 0) return rows
    } else if (tab === "gguf") {
      const rows = await queryHfHubApi({ filter: "gguf", sort: "trendingScore", direction: "-1", limit: lim })
      if (rows.length > 0) return rows
      return await queryHfHubApi({ filter: "gguf", sort: "downloads", direction: "-1", limit: lim })
    } else {
      const rows = await queryHfHubApi({ sort: "trendingScore", direction: "-1", limit: lim })
      if (rows.length > 0) return rows
      return await queryHfHubApi({ sort: "downloads", direction: "-1", limit: lim })
    }
  } catch {
    // fallback to hf CLI below
  }
  const fallbackQuery = tab === "empyrean" ? "empyrean" : tab === "gguf" ? "gguf" : ""
  return searchHfModels(fallbackQuery, limit)
}

export async function searchHfModels(query: string, limit = 18): Promise<HfSearchHit[]> {
  const trimmed = query.trim()
  const count = Math.max(1, Math.min(40, limit))
  const lim = String(count)
  try {
    const params: Record<string, string> = { sort: "downloads", direction: "-1", limit: lim }
    if (trimmed) params.search = trimmed
    return (await queryHfHubApi(params)).slice(0, count)
  } catch {
    // Fallback to authenticated hf CLI
  }
  const args = ["models", "ls", "--sort", "downloads", "--limit", lim, "--json"]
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
  return mapHubRows(rows).slice(0, count)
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

    const finishWithOptionalAutotune = (
      finalRadPath: string,
      converted: boolean,
      baseMessage: string,
    ) => {
      if (cancelled) {
        activeChild = null
        hooks.onDone({ ok: false, finalRadPath: "", converted, code: 130, message: "Cancelled." })
        return
      }
      if (!hooks.cfg?.autoTuneDownloads || !existsSync(PATHS.radAutotuneBin)) {
        activeChild = null
        hooks.onDone({
          ok: true,
          finalRadPath,
          converted,
          code: 0,
          message: baseMessage,
        })
        return
      }
      hooks.onPhase("Auto-tuning into Fleet (rad-autotune)...")
      hooks.onOutput(`=== rad-autotune ${basename(finalRadPath)} -> ${PATHS.fleetYaml} ===`)
      const tuneChild = runRadAutotune(
        finalRadPath,
        { targetCtx: plan.maxCtx, fleetYaml: PATHS.fleetYaml, apply: true },
        (line) => hooks.onOutput(line),
        (tuneRes) => {
          activeChild = null
          if (tuneRes.ok) {
            hooks.onDone({
              ok: true,
              finalRadPath,
              converted,
              code: 0,
              message: `Ready in Fleet (autotuned): ${basename(finalRadPath)}`,
            })
          } else {
            // The container itself is fine — be explicit about what did NOT happen
            // instead of burying it as a parenthetical warning on a success message.
            hooks.onDone({
              ok: false,
              finalRadPath,
              converted,
              code: tuneRes.code,
              message: `${basename(finalRadPath)} converted fine, but auto-tune FAILED (exit ${tuneRes.code}) — it is NOT in the Fleet and will not hot-swap. Inspect: empyrean autotune ${basename(finalRadPath)} --apply`,
            })
          }
        },
      )
      activeChild = tuneChild
    }

    // Already .rad -> verify the container structurally before trusting it
    if (plan.inspection.format === "rad") {
      const foundRad = findDownloadedRadFile(plan.downloadDir, plan.selectedFile) || plan.outputRadPath
      hooks.onPhase("Verifying .rad container...")
      void verifyRadContainer(foundRad).then((verdict) => {
        if (!verdict.ok) {
          activeChild = null
          hooks.onOutput(`✗ verification failed: ${verdict.summary}`)
          hooks.onDone({
            ok: false,
            finalRadPath: "",
            converted: false,
            code: 1,
            message: `Downloaded .rad failed verification: ${verdict.summary}`,
          })
          return
        }
        hooks.onOutput(`✓ verified: ${verdict.summary}`)
        finishWithOptionalAutotune(
          foundRad,
          false,
          `Already Empyrean (.rad) — verified, ready to serve: ${basename(foundRad)}`,
        )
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
        setFlags: plan.setFlags,
      },
      (line) => hooks.onOutput(line),
      (convCode) => {
        activeChild = null
        if (cancelled) {
          hooks.onDone({ ok: false, finalRadPath: "", converted: false, code: 130, message: "Conversion cancelled." })
          return
        }
        if (convCode === 0) {
          hooks.onPhase("Verifying converted container...")
          void verifyRadContainer(plan.outputRadPath).then((verdict) => {
            activeChild = null
            if (!verdict.ok) {
              hooks.onOutput(`✗ verification failed: ${verdict.summary}`)
              hooks.onDone({
                ok: false,
                finalRadPath: "",
                converted: false,
                code: 1,
                message: `Conversion produced a broken container (${verdict.summary}); raw files kept at ${plan.downloadDir}`,
              })
              return
            }
            hooks.onOutput(`✓ verified: ${verdict.summary}`)
            finishWithOptionalAutotune(
              plan.outputRadPath,
              true,
              `Downloaded & auto-converted to .rad — verified, ready to serve: ${basename(plan.outputRadPath)}`,
            )
          })
          return
        }
        hooks.onDone({
          ok: false,
          finalRadPath: "",
          converted: false,
          code: convCode,
          message: `Auto-conversion failed (exit ${convCode}); raw files kept at ${plan.downloadDir}`,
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
