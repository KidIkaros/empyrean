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
): FitEstimate {
  const vramGb = vramTotalBytes > 0 ? vramTotalBytes / (1024 ** 3) : 15.9
  const hostGb = hostBudgetBytes > 0 ? hostBudgetBytes / (1024 ** 3) : 20
  const id = repoId.toLowerCase()
  const isMoe = isLikelyMoeRepo(id)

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

  const gpuUsable = Math.max(4, vramGb - 2.0)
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

export interface HubPreset {
  id: string
  label: string
  query: string
  author?: string
}

export const HUB_PRESETS: HubPreset[] = [
  { id: "rad", label: "Radiance .rad", query: "radiance" },
  { id: "qwen4", label: "Qwen 4", query: "qwen4" },
  { id: "gemma4", label: "Gemma 4", query: "gemma-4" },
  { id: "uncensored", label: "Uncensored / Abliterated", query: "abliterated" },
]

export async function searchHuggingFace(query: string, signal?: AbortSignal): Promise<HfRepoSummary[]> {
  const q = query.trim() || "radiance"
  const url = `https://huggingface.co/api/models?search=${encodeURIComponent(q)}&sort=downloads&direction=-1&limit=24`
  const r = await fetch(url, { signal })
  if (!r.ok) throw new Error(`Hugging Face API returned ${r.status}`)
  const data = (await r.json()) as Array<{
    id?: string
    downloads?: number
    likes?: number
    lastModified?: string
    tags?: string[]
  }>
  return data
    .filter((d) => typeof d.id === "string" && d.id.length > 0)
    .map((d) => {
      const id = d.id!
      const tags = Array.isArray(d.tags) ? d.tags : []
      const lower = id.toLowerCase()
      return {
        id,
        downloads: typeof d.downloads === "number" ? d.downloads : 0,
        likes: typeof d.likes === "number" ? d.likes : 0,
        lastModified: d.lastModified,
        tags,
        isRad: lower.includes("rad") || lower.includes("iq8r") || lower.includes("iqr-v4") || lower.includes("iq4r") || lower.includes("exl3") || tags.includes("radiance"),
        isGguf: lower.includes("gguf") || tags.includes("gguf"),
      }
    })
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
