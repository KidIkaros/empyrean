// A small, durable snapshot of one model's engine anatomy, taken from the same /graph and
// /server_info routes the Details tab reads. Kept in the browser so the Data Center and the
// optimizer can use it while the model is cold. No prompts, paths, or keys are stored.
export interface KernelInfo {
  kernel: string; plugin?: string; family?: string
  computes?: string; shape?: string; dtypes?: string; geometry?: string; constraints?: string[]
}
export interface GraphWeight { name?: string; bytes: number; dtype?: string; shape?: string; tier?: string; access?: string }
export interface GraphBand { span: string; device?: KernelInfo; host?: KernelInfo }
export interface GraphOp {
  op: string; index: number; geometry: string; count?: number; ranged?: string; range_lo?: number; range_hi?: number
  schema?: { doc?: string }
  weights?: GraphWeight[]
  bands?: GraphBand[]
}
export interface ModelGraph {
  model?: { arch?: string; quant?: string; n_layers?: number; n_embd?: number; n_vocab?: number; world?: number; max_seqs?: number; max_tok?: number }
  counts?: { ops?: number; weights?: number; weight_bytes?: number; arena_bytes?: number; host_arena_bytes?: number; scratch_bytes?: number; kv_groups?: number }
  plugins?: { name: string; version?: string; kernels?: number; build_target?: string; description?: string }[]
  ops: GraphOp[]
  order?: number[]
  drafter?: { name?: string; kind?: string; depth?: number; window?: number; block?: number }
  notes?: string[]
}
export interface ModelInfo {
  server?: { max_model_len?: number; max_num_seqs?: number }
  engine?: Record<string, unknown>
  endpoints?: string[]
  request_defaults?: Record<string, unknown>
}

export interface ProfileKernelFamily { name: string; launches: number }
export interface ProfileLibrary { name: string; launches: number }

export interface ModelProfile {
  capturedAt: number
  arch: string
  quant: string
  layers: number | null
  width: number | null
  vocab: number | null
  maxContext: number | null
  maxSeqs: number | null
  ops: number | null
  weights: number | null
  weightBytes: number | null
  arenaBytes: number | null
  hostArenaBytes: number | null
  scratchBytes: number | null
  /** Reserved KV cache bytes; taken from the live model stats at capture time when available. */
  kvBytes: number | null
  drafter: { name: string; kind?: string; depth?: number; block?: number } | null
  families: ProfileKernelFamily[]
  libraries: ProfileLibrary[]
  weightTiers: { onCard: number; host: number; drive: number } | null
  notes: string[]
}

/** The kernel the Details tab names for an op: the first band with a device or host kernel. */
export function kernelOf(op: GraphOp): KernelInfo | null {
  for (const b of op.bands ?? []) {
    const k = b.device ?? b.host
    if (k?.kernel) return k
  }
  return null
}

export const familyOf = (op: GraphOp) => kernelOf(op)?.family || op.op

const LIMIT_NOTES = 4
const LIMIT_FAMILIES = 8
const LIMIT_LIBRARIES = 5

/** Turn the raw engine graph into the compact profile stored for the Data Center. */
export function buildProfile(
  graph: ModelGraph | null | undefined,
  info?: ModelInfo | null,
  opts: { kvBytes?: number | null; now?: number } = {},
): ModelProfile | null {
  if (!graph || !Array.isArray(graph.ops) || graph.ops.length === 0) return null
  const m = graph.model ?? {}
  const c = graph.counts ?? {}
  const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null)
  const families = new Map<string, number>()
  const libraries = new Map<string, number>()
  let onCard = 0
  let host = 0
  let drive = 0
  let sawTier = false
  for (const op of graph.ops) {
    const launches = op.count ?? 1
    families.set(familyOf(op), (families.get(familyOf(op)) ?? 0) + launches)
    const k = kernelOf(op)
    if (k?.plugin) libraries.set(k.plugin, (libraries.get(k.plugin) ?? 0) + launches)
    for (const w of op.weights ?? []) {
      const tier = w.tier
      if (!tier) continue
      sawTier = true
      if (tier === "vram") onCard += w.bytes || 0
      else if (tier === "pinned" || tier === "host" || tier === "ram") host += w.bytes || 0
      else if (tier === "disk" || tier === "ssd" || tier === "drive") drive += w.bytes || 0
    }
  }
  const rank = (mp: Map<string, number>, limit: number) =>
    [...mp.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, limit)
      .map(([name, launches]) => ({ name, launches }))
  const drafter = graph.drafter?.name
    ? { name: graph.drafter.name, kind: graph.drafter.kind, depth: num(graph.drafter.depth) ?? undefined, block: num(graph.drafter.block) ?? undefined }
    : null
  const notes = (graph.notes ?? []).filter((n) => typeof n === "string" && n.trim())
    .slice(0, LIMIT_NOTES)
    .map((n) => (n.length > 220 ? n.slice(0, 219) + "…" : n))
  return {
    capturedAt: opts.now ?? Date.now(),
    arch: m.arch ?? (typeof info?.engine?.arch === "string" ? info.engine.arch : ""),
    quant: m.quant ?? "",
    layers: num(m.n_layers),
    width: num(m.n_embd),
    vocab: num(m.n_vocab),
    maxContext: num(info?.server?.max_model_len),
    maxSeqs: num(info?.server?.max_num_seqs) ?? num(m.max_seqs),
    ops: num(c.ops) ?? graph.ops.length,
    weights: num(c.weights),
    weightBytes: num(c.weight_bytes),
    arenaBytes: num(c.arena_bytes),
    hostArenaBytes: num(c.host_arena_bytes),
    scratchBytes: num(c.scratch_bytes),
    kvBytes: typeof opts.kvBytes === "number" && opts.kvBytes > 0 ? opts.kvBytes : null,
    drafter,
    families: rank(families, LIMIT_FAMILIES),
    libraries: rank(libraries, LIMIT_LIBRARIES),
    weightTiers: sawTier ? { onCard, host, drive } : null,
    notes,
  }
}

const STORAGE_KEY = "empyrean.studio.model-profiles.v1"
const MAX_PROFILES = 64

function sameProfile(a: ModelProfile, b: ModelProfile): boolean {
  return JSON.stringify({ ...a, capturedAt: 0 }) === JSON.stringify({ ...b, capturedAt: 0 })
}

/** Profiles saved in this browser, keyed by canonical model id. Invalid entries are skipped. */
export function loadProfiles(): Record<string, ModelProfile> {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {}
    const out: Record<string, ModelProfile> = {}
    for (const [id, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (!id || !value || typeof value !== "object") continue
      const p = value as Partial<ModelProfile>
      if (typeof p.arch !== "string" || !Array.isArray(p.families) || !Array.isArray(p.libraries) || !Array.isArray(p.notes)) continue
      out[id] = p as ModelProfile
    }
    return out
  } catch {
    return {}
  }
}

/** Save one profile. Returns false when the stored profile already has the same data. */
export function saveProfile(modelId: string, profile: ModelProfile): boolean {
  if (!modelId || !profile) return false
  try {
    const all = loadProfiles()
    const prev = all[modelId]
    if (prev && sameProfile(prev, profile)) return false
    all[modelId] = profile
    const ids = Object.keys(all).sort((a, b) => (all[b].capturedAt ?? 0) - (all[a].capturedAt ?? 0))
    for (const id of ids.slice(MAX_PROFILES)) delete all[id]
    localStorage.setItem(STORAGE_KEY, JSON.stringify(all))
    return true
  } catch {
    return false
  }
}

export function profileOf(modelId: string): ModelProfile | null {
  return loadProfiles()[modelId] ?? null
}

export function drafterLabel(profile: ModelProfile | null | undefined): string {
  const d = profile?.drafter
  if (!d) return "none"
  return [d.name, d.depth != null ? `depth ${d.depth}` : "", d.block != null ? `block ${d.block}` : ""].filter(Boolean).join(" · ")
}
