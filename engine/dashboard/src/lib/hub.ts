// Empyrean Studio — Model Hub helpers: storage-tier detection, hardware fit estimation,
// Hugging Face API search, pre-flight onboard plans, and live convert/tune jobs.

import { api, type FleetModel } from "./api"

export type StorageTier = "nvme" | "usb" | "unknown"

export function storageTierOf(m: Pick<FleetModel, "file" | "metadata">): StorageTier {
  const meta = m.metadata?.storage
  if (meta === "nvme") return "nvme"
  if (meta === "usb") return "usb"
  const f = (m.file ?? "").toLowerCase()
  if (f.includes("/mnt/usb") || f.includes("/media/")) return "usb"
  if (f.includes("/home/") || f.includes("/local/share/radiance/hot") || f.includes("nvme")) return "nvme"
  return "unknown"
}

export function storageLabel(tier: StorageTier): { label: string; hint: string } {
  if (tier === "nvme") return { label: "NVMe", hint: "Fast local storage (~5–10s cold load)" }
  if (tier === "usb") return { label: "USB", hint: "USB SSD (~266 MB/s O_DIRECT cold load)" }
  return { label: "Disk", hint: "Storage tier not reported" }
}

export type FitVerdict = "gpu" | "hybrid" | "three_tier" | "stretch"

/** Free VRAM auto-tune requires while a candidate is loaded (mirrors rad-hillclimb). */
export const VRAM_HEADROOM_FLOOR_GIB = 1.5

/** Architectures whose engine plugin declares a streamed KV path (kv_stream_ok). */
export const KV_STREAM_ARCH_PREFIXES = ["glm5next", "ernie55", "hyv4flash", "qwen4exp", "raon1mini"]
const KV_STREAM_NAME_HINTS = ["glm5", "glm-5", "ernie5", "ernie-5", "hyv4", "raon", "qwen4-35b", "qwen-4-35b", "qwen3.8-flash-next", "qwen3.8-next-flash"]

export function supportsHostKv(archOrName?: string | null): boolean {
  const s = (archOrName ?? "").toLowerCase()
  if (!s) return false
  const arch = s === "qwen4" || s === "qwen4_moe" ? "qwen4exp" : s
  if (KV_STREAM_ARCH_PREFIXES.some((p) => arch.startsWith(p))) return true
  return KV_STREAM_NAME_HINTS.some((k) => s.includes(k))
}

export interface FitEstimate {
  verdict: FitVerdict
  label: string
  estVramGb: number
  note: string
}

export function isLikelyMoeRepo(repoId: string): boolean {
  const id = repoId.toLowerCase()
  if (id.includes("muse-glimmer") || id.includes("muse_glimmer") || id.includes("qwen3.8-27b") || id.includes("gemma-4-31b") || id.includes("gemma4-31b")) {
    return false
  }
  return /(?:^|[-_/])a\d+b(?:[-_/]|$)|moe|mixtral|gpt-oss|ling-3|nemochonk|deepseek-v4/.test(id)
}

/** Empowering 4-tier VRAM/RAM/SSD estimator — never blocks runnable models with "Too large". */
export function estimateFit(
  repoId: string,
  vramTotalBytes: number,
  hostBudgetBytes: number,
  sizeBytes?: number | null,
  opts?: { isMoe?: boolean },
): FitEstimate {
  const vramGb = vramTotalBytes > 0 ? vramTotalBytes / (1024 ** 3) : 15.9
  const hostGb = hostBudgetBytes > 0 ? hostBudgetBytes / (1024 ** 3) : 20
  const id = repoId.toLowerCase()
  // config.json's expert count is ground truth when the drill-down has it;
  // the name heuristic is the fallback for unexplored rows.
  const isMoe = opts?.isMoe ?? isLikelyMoeRepo(id)

  let estGb = 0
  if (typeof sizeBytes === "number" && sizeBytes > 0) {
    estGb = sizeBytes / (1024 ** 3)
  } else {
    const pm = /(?:^|[-_/])(\d+(?:\.\d+)?)\s*b(?:[-_/]|$)/i.exec(id)
    const paramsB = pm ? parseFloat(pm[1]) : 8
    let bpp = 0.58
    if (/bf16|f16|fp16/.test(id)) bpp = 2.0
    else if (/iq8|q8|i8|w8|fp8/.test(id)) bpp = 1.05
    else if (/iq6|q6|i6/.test(id)) bpp = 0.8
    else if (/iq5|q5|i5/.test(id)) bpp = 0.68
    else if (/iq4|q4|i4|w4|exl3|awq|gptq/.test(id)) bpp = 0.55
    else if (/iq3|q3|i3/.test(id)) bpp = 0.42
    else if (/iq2|q2|i2/.test(id)) bpp = 0.3
    estGb = paramsB * bpp
  }

  // Reserve desktop overhead plus the auto-tune VRAM headroom floor, so a model
  // labeled All-GPU can pass the headroom gate that auto-tune enforces while loaded.
  const gpuUsable = Math.max(4, vramGb - 2.0 - VRAM_HEADROOM_FLOOR_GIB)
  const hybridUsable = gpuUsable + Math.max(4, hostGb)

  if (estGb <= gpuUsable) {
    return {
      verdict: "gpu",
      label: "All-GPU",
      estVramGb: estGb,
      note: `~${estGb.toFixed(1)} GiB est. vs ${gpuUsable.toFixed(1)} GiB usable VRAM — max speed`,
    }
  }
  if (!isMoe) {
    return {
      verdict: "stretch",
      label: "Stretch · Offload",
      estVramGb: estGb,
      note: `~${estGb.toFixed(1)} GiB dense — runnable with vision-in-RAM + i4r KV (~8–12 tok/s PCIe; IQ3R fits faster)`,
    }
  }
  if (estGb <= hybridUsable) {
    return {
      verdict: "hybrid",
      label: "Hybrid · VRAM + RAM",
      estVramGb: estGb,
      note: `~${estGb.toFixed(1)} GiB MoE — auto-wires expert_tiered (hot experts pinned in VRAM)`,
    }
  }
  return {
    verdict: "three_tier",
    label: "3-Tier · VRAM + RAM + SSD",
    estVramGb: estGb,
    note: `~${estGb.toFixed(1)} GiB MoE — auto-wires weights-disk-tier: true (NVMe strongly boosts speed)`,
  }
}

export interface HfRepoSummary {
  id: string
  downloads: number
  likes: number
  lastModified?: string
  tags: string[]
  isRad: boolean
  isGguf: boolean
}

export interface HubLane {
  id: string
  label: string
  hint: string
  search: Partial<HfSearchParams>
}

export interface HfSearchParams {
  query: string
  author: string
  pipelineTag: string
  filter: string
  sort: "trendingScore" | "downloads" | "likes" | "createdAt" | "lastModified"
  limit: number
}

export const DEFAULT_SEARCH: HfSearchParams = {
  query: "",
  author: "",
  pipelineTag: "",
  filter: "",
  sort: "trendingScore",
  limit: 24,
}

/* exploration lanes — each is a server-side HF query shape, not a local inventory
 * filter. the hub is for discovering what exists out there; conversion makes any
 * of it servable here. */
export const HUB_LANES: HubLane[] = [
  { id: "trending", label: "Trending", hint: "What the community is downloading right now", search: { sort: "trendingScore" } },
  { id: "new", label: "New releases", hint: "Freshly published text-generation models", search: { sort: "createdAt", pipelineTag: "text-generation" } },
  { id: "liked", label: "Most liked", hint: "All-time community favorites", search: { sort: "likes" } },
  { id: "vision", label: "Vision", hint: "Image-understanding models (image-text-to-text)", search: { pipelineTag: "image-text-to-text", sort: "downloads" } },
  { id: "moe", label: "MoE", hint: "Mixture-of-experts — Empyrean's expert-tiered sweet spot", search: { filter: "moe", sort: "downloads" } },
  { id: "gguf", label: "GGUF", hint: "GGUF-quantized repos — convertible to .rad", search: { filter: "gguf", sort: "downloads" } },
  { id: "rad", label: "Ready .rad", hint: "Pre-converted Empyrean containers — zero conversion, download & serve", search: { author: "StillDeadcode", sort: "downloads" } },
  { id: "uncensored", label: "Uncensored", hint: "Abliterated / uncensored community fine-tunes", search: { query: "abliterated", sort: "downloads" } },
]

export const PIPELINE_TAGS: Array<{ id: string; label: string }> = [
  { id: "", label: "Any task" },
  { id: "text-generation", label: "Text generation" },
  { id: "image-text-to-text", label: "Vision (image+text)" },
  { id: "automatic-speech-recognition", label: "Speech recognition" },
  { id: "text-to-speech", label: "Text to speech" },
  { id: "image-to-video", label: "Image to video" },
  { id: "text-to-image", label: "Text to image" },
]

export const SORTS: Array<{ id: HfSearchParams["sort"]; label: string }> = [
  { id: "trendingScore", label: "Trending" },
  { id: "downloads", label: "Most downloaded" },
  { id: "likes", label: "Most liked" },
  { id: "createdAt", label: "Newest" },
  { id: "lastModified", label: "Recently updated" },
]

export async function searchHuggingFace(params: HfSearchParams, signal?: AbortSignal): Promise<HfRepoSummary[]> {
  const q = new URLSearchParams()
  const query = params.query.trim()
  q.set("q", query === "" ? "*" : query)
  q.set("limit", String(params.limit))
  if (params.author.trim()) q.set("author", params.author.trim())
  if (params.pipelineTag) q.set("pipeline_tag", params.pipelineTag)
  if (params.filter) q.set("filter", params.filter)
  if (params.sort) q.set("sort", params.sort)
  q.set("direction", "-1")
  return api<HfRepoSummary[]>(`admin/hf/search?${q.toString()}`, { signal })
}

/* ---- per-repo drill-down (lazy expand) ---- */

export interface HfFileVariant {
  path: string
  size_bytes: number
  quant: string | null
}

export interface HfRepoDetail {
  id: string
  downloads: number
  likes: number
  lastModified?: string
  createdAt?: string
  tags: string[]
  pipeline_tag?: string | null
  library_name?: string | null
  params_b: number | null
  primary_weights_bytes: number
  rad_variants: HfFileVariant[]
  gguf_variants: HfFileVariant[]
  safetensors_bytes: number
  safetensors_shards: number
  total_bytes: number
  arch: {
    arch?: string
    layers?: number
    experts?: number
    is_moe?: boolean
    has_vision?: boolean
    source_quant?: string
  }
  conversion: {
    path: "prebuilt-rad" | "recipe-covered" | "convert-unknown-arch" | "gguf-convert" | "no-weights"
    note: string
    recipes: Array<{ recipe: string; matched_on: string; needs_calibration: boolean }>
  }
  card_excerpt: string
}

export async function fetchRepoDetail(repoId: string, signal?: AbortSignal): Promise<HfRepoDetail> {
  return api<HfRepoDetail>(`admin/hf/repo?id=${encodeURIComponent(repoId)}`, { signal })
}

/* ---- checkpoint health scan (weight-xray) ---- */

export interface XrayWorstLayer {
  layer: number | null
  dead_pct: number | null
}

export interface XrayScanResult {
  ok: boolean
  target: string
  cached?: boolean
  /* fail: collapsed checkpoint / forensic hard-fail — warn: heuristic dead band or
   * scan warnings — clean: nothing measurable wrong — unmeasurable: the format
   * cannot answer the dead-neuron question — unavailable: scan never ran. */
  verdict: "fail" | "warn" | "clean" | "unmeasurable" | "unavailable"
  verdict_reasons?: string[]
  format?: string | null
  dead?: {
    measurable: boolean
    exact_dead_pct: number | null
    effective_dead_pct: number | null
    near_zero_pct: number | null
    layers_scanned: number | null
    layers_total: number | null
    coverage?: string | null
    worst_layers: XrayWorstLayer[]
  } | null
  health?: {
    overall_status: string | null
    checks: Record<string, { status: string | null; reason: string }> | null
  } | null
  network_mb?: number
  scanned_at?: string
  elapsed_sec?: number
  partial?: boolean
  error?: { kind: string; message: string } | null
}

export async function fetchXrayScan(repoId: string, signal?: AbortSignal): Promise<XrayScanResult> {
  return api<XrayScanResult>(`admin/xray/scan?repo=${encodeURIComponent(repoId)}`, { signal })
}

/* ---- local library scan ---- */

export interface LocalRadFile {
  path: string
  realpath: string
  size_bytes: number
  registered: boolean
  root: string
}

export interface LocalCheckpoint {
  path: string
  kind: "safetensors" | "gguf"
  shards?: number
  size_bytes: number
  root: string
}

export interface LocalScanResult {
  roots: string[]
  rad: LocalRadFile[]
  checkpoints: LocalCheckpoint[]
  truncated: boolean
  scanned_ms: number
  registered_count: number
}

export async function scanLocalLibrary(signal?: AbortSignal): Promise<LocalScanResult> {
  return api<LocalScanResult>("admin/local/scan", { signal })
}

/* installed-state matching: a repo is already in the fleet when its slug tokens
 * appear in a fleet model's .rad basename. heuristic, honestly labeled — the
 * naming convention (org/model -> model.rad) is what rad-prep itself writes. */
export function installedMatchFor(repoId: string, fleetFiles: string[]): boolean {
  const slug = repoId.split("/").pop()?.toLowerCase() ?? ""
  if (!slug) return false
  const slugNorm = slug.replace(/[^a-z0-9]+/g, "")
  for (const file of fleetFiles) {
    const base = (file.split("/").pop() ?? "").toLowerCase().replace(/\.rad$/, "").replace(/[^a-z0-9]+/g, "")
    if (!base) continue
    if (base === slugNorm) return true
    // the .rad name carries quant/variant suffixes the repo name lacks:
    // qwen3.8-27b-iqr-v4 (repo) -> qwen38-27b-iq8r-v4.rad — containment is the tell.
    if (base.startsWith(slugNorm.slice(0, Math.max(8, slugNorm.length - 8)))) return true
  }
  return false
}

export function pullCommandFor(repoId: string): string {
  return `empyrean add ${repoId}`
}

export function convertCommandFor(repoId: string): string {
  const slug = repoId.split("/").pop()?.toLowerCase().replace(/[^a-z0-9._-]+/g, "-") ?? "model"
  return `engine/build/bin/rad-convert ~/models/${slug} -o ~/.local/share/empyrean/fast/${slug}.rad --max-ctx 65536`
}

/* ---- Server-backed pre-flight advisor & live onboard/tune jobs ---- */

export interface OnboardSecurity {
  status: "clean" | "caution" | "danger"
  safetensors_only?: boolean
  has_pickle?: boolean
  has_remote_code?: boolean
  template_risk?: boolean
  findings?: string[]
  summary?: string
}

export interface TuningOutlook {
  bandwidth_gbs: number | null
  bandwidth_source: string
  bandwidth_measured: boolean
  depth_tokens: number
  depth_samples: number
  depth_regression_guard_pct: number
  vram_headroom_floor_mib: number
  host_kv: { available: boolean; ring_tokens: number | null; lever: string | null; note: string }
  projected_decode_tps: number | null
  projected_note?: string | null
  checks: string[]
}

export interface OnboardPlan {
  ok: boolean
  target: string
  kind: string
  arch?: string | null
  is_moe?: boolean | null
  has_vision?: boolean
  verdict: string
  tier_label?: string
  can_install?: boolean
  tier_config?: Record<string, unknown>
  security?: OnboardSecurity
  warnings?: string[]
  summary: string
  prebuilt_rads?: Array<{ name: string; size_gb: number; verdict: string; tier_label?: string }>
  recipes?: string[]
  selected_recipe?: string | null
  recommended_action?: string
  est_cold_load_s?: number | null
  est_tps_note?: string | null
  tuning_outlook?: TuningOutlook
  next_steps?: string[]
}

export interface OnboardJob {
  id: string
  mode: "add" | "tune" | "audit"
  target: string
  status: "running" | "done" | "failed" | "cancelled"
  stage: string
  started_unix: number
  finished_unix: number
  exit_code: number
  lines: string[]
}

export interface OnboardStatusResponse {
  active: boolean
  job: OnboardJob | null
}

export async function fetchOnboardPlan(target: string): Promise<OnboardPlan> {
  return api<OnboardPlan>("admin/onboard/plan", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ target }),
  })
}

export async function startOnboardJob(req: {
  mode: "add" | "tune" | "audit"
  target: string
  tune?: boolean
  fast?: boolean
  pack?: "auto" | "quick" | "agent" | "full"
}): Promise<OnboardStatusResponse> {
  return api<OnboardStatusResponse>("admin/onboard/run", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(req),
  })
}

export async function fetchOnboardStatus(): Promise<OnboardStatusResponse> {
  return api<OnboardStatusResponse>("admin/onboard/status")
}

export async function cancelOnboardJob(): Promise<OnboardStatusResponse> {
  return api<OnboardStatusResponse>("admin/onboard/cancel", { method: "POST" })
}
