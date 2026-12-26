// What the page asks the engine for. Everything it draws every second comes from /history, which
// the process answers from its sampler's last read: an open page reads nothing of a running model.
// /sessions, /graph and /server_info are asked for once, when their view is opened.

export interface Columns { [name: string]: (number | null)[] }
/** A model served through a runtime LoRA reads as `base:adapter`; the tabs slice by adapter. */
export const splitModel = (id: string): { base: string; adapter: string | null } => {
  const i = id.lastIndexOf(":")
  return i < 0 ? { base: id, adapter: null } : { base: id.slice(0, i), adapter: id.slice(i + 1) }
}
export interface LoRAStat { name: string; requests: number; prompt_tokens: number; output_tokens: number; running: number }
export interface FinishedRequest {
  id: string; prompt: number; out: number; ctx: number
  ttft: number | null; pf: number | null; tps: number | null; at: number; lora?: string
}
export interface HistoryBody<Live> {
  keep_s: number
  t: number[]
  c: Columns
  requests?: FinishedRequest[]
  live: Live | null
}

export interface FleetModel {
  id: string; state: string; file?: string; aliases?: string[]
  priority?: number; pinned?: boolean; tp?: number
  parks?: number; restores?: number; loads?: number; unloads?: number
  in_flight?: number; waiting?: number
  cards?: number[]; vram_bytes_per_card?: number; parked_bytes_per_card?: number
  /** What the model holds on each accelerator now, in any state (loading and partly parked too). */
  vram_bytes_by_card?: Record<string, number>
  host_bytes?: number; host_pinned_bytes?: number; drive_bytes?: number
  park_seconds?: number; restore_seconds?: number; load_seconds?: number; ttl_seconds?: number
  doing?: string; waiting_for?: string; error?: string; warm?: boolean; in_place?: boolean
  /** Engine-reported load progress, present while the engine is neither serving nor parked:
   * phase walks preparing -> reading -> starting; the byte counts exist once the read total
   * is known. This is real measured progress, unlike anything inferable from VRAM. */
  load_progress?: { phase?: string; read_bytes?: number; total_bytes?: number }
  park?: { ram?: string; restore?: string; vram?: string }
  capabilities?: Record<string, unknown>
  /** Operator-authored notes from fleet.yaml's metadata: key — display_name is the one the
   * naming law renders. Absent entirely when the entry configures none. */
  metadata?: { display_name?: unknown } & Record<string, unknown>
  parent?: string; adapter?: boolean
}
export interface FleetCard {
  card: number; name?: string; vram_bytes?: number; free_bytes?: number; busy?: number; power_w?: number; temp_c?: number; queues?: number; queues_idle?: number; queue_bytes?: number
  /** Each only where the driver reports it: memory busy as a ratio, clocks in MHz, the memory's
   * temperature beside the junction's, and the fan as a percentage of its full speed. */
  mem_busy?: number; sclk_mhz?: number; mclk_mhz?: number; temp_mem_c?: number; fan_pct?: number
}
export interface Fleet {
  version: string; uptime_s: number
  models: FleetModel[]; cards: FleetCard[]
  groups: { name: string; kind: string; members: string[] }[]
  host: { budget_bytes?: number; copies_bytes?: number; held_bytes?: number; disk_tier?: string }
  warm_up: { queued?: number; loading?: string | null; drive_only_bytes?: number }
  /* Written by empyrean-mesh, surfaced by the engine, absent when no book exists. The pin
   * is truncated to its 8-char pinprint engine-side; no IPs, hostnames or paths cross. */
  mesh_sessions?: { total?: number; active?: number; last_established_unix?: number; last_attested_pinprint?: string }
}

// What the page reads of each route's object. Every field read is declared here (the compiler
// refuses any other), and the engine's tests check that the routes emit each one
// (tools/dashboard_embed.py copies these names into the compiled-in header).
export interface RunningRequest {
  id: string | number; state: string; prompt: number; computed: number; cached: number; output: number
  max: number; age_s: number; tps: number; lora?: string
}
export interface DraftPosition { reached: number; rate: number }
export interface ExpertTier { name: string; units: number; bytes: number }
export interface Experts { n_units: number; tiered?: boolean; tiers: ExpertTier[]; layer_units?: number[]; layer_resident?: number[] }
export interface Stats {
  model: string; uptime_s: number
  in_flight: number; max_num_seqs?: number
  jobs: { running: number; done: number; failed: number; total_ms: number; last_ms: number }
  running?: number; waiting?: number
  kv_bytes_used?: number; kv_bytes_total?: number
  // The pool in tokens: held now, what it holds at present, and the most it could hold if every block
  // of its carve (VRAM lent to the experts included) were the cache's.
  kv_tokens_used?: number; kv_tokens_total?: number; kv_tokens_max?: number
  // The step running now (0 prefill, 1 decode, 2 mixed; -1 none) and its age in seconds.
  step_open_phase?: number; step_open_s?: number
  prefix_hit_rate?: number; prefill_tps?: number; decode_tps?: number
  total_requests?: number; preemptions?: number
  step_ns_decode_best?: number
  draft_positions?: DraftPosition[]
  requests?: RunningRequest[]
  experts?: Experts
  loras?: LoRAStat[]
  // The vision encoder: images and patches encoded and the time spent on them (counters since the
  // model loaded), and the images waiting for it now.
  encode_items?: number; encode_patches?: number; encode_ns?: number; encode_pending?: number
  // KV given up since the model started, in tokens, by from (vram, vram_to_host, host, running,
  // hit) and why, as radiance:kv_dropped_tokens_total; and snapshots given up, by why.
  kv_dropped?: Record<string, Record<string, number>>
  snapshots_dropped?: Record<string, number>
  // Intrinsic residual/neuron-lens statistics accumulated across /v1/hidden_state readouts.
  neuron_lens?: NeuronLensStats
}
export interface NeuronLensChannel { channel: number; mean: number; std: number; abs_max: number; active_rate: number }
export interface NeuronLensHit { channel: number; value: number; z_score: number }
export interface NeuronLensStats {
  available: boolean; dim: number; samples: number
  l2_norm_mean: number; l2_norm_min: number; l2_norm_max: number
  effective_rank_pr: number; anisotropy_mean_norm: number; outlier_ratio: number
  top_variance_channels: NeuronLensChannel[]
  last_active_channels: NeuronLensHit[]
}
export interface Session { id: number | string; label?: string; tokens: number; bytes: number; idle_s: number; on_device: number; on_host: number; moving: boolean; snapshots: number; resume_tokens: number; lora?: string }
export interface Sessions {
  sessions: Session[]; enabled?: boolean
  pool?: { tokens_used: number; tokens_total: number; bytes_used: number; bytes_total: number }
  occupancy?: { host_bytes: number; host_cap_bytes: number }
  linear?: { checkpoints_written: number }
  prefix_hit_rate?: number
}

let apiKey: string | null = null
try { apiKey = localStorage.getItem("radiance.key") } catch { /* storage may be blocked */ }
/* The launcher handoff: whoever opens the dashboard may carry the key in the URL fragment
 * (#key=...). The fragment never leaves the browser — it is not sent to the server, not
 * written to engine logs — and it is stripped from history immediately, so the handoff is
 * exactly as exposed as the paste-it-yourself flow it replaces. */
const listeners = new Set<() => void>()
let needKey = false

function applyHashHandoff(): boolean {
  try {
    const m = location.hash.replace(/^#/, "").match(/(?:^|&)key=([^&]+)/)
    if (!m) return false
    apiKey = decodeURIComponent(m[1])
    try { localStorage.setItem("radiance.key", apiKey) } catch { /* as above */ }
    history.replaceState(null, "", location.pathname + location.search)
    /* a fresh key landing means any outstanding need-key state is obsolete — the next
     * request carries the new material, and the dialog must not argue with it */
    if (needKey) { needKey = false }
    listeners.forEach((f) => f())
    return true
  } catch { /* no location in odd embedders */ }
  return false
}
applyHashHandoff()
/* The launcher reuses an open dashboard tab: navigating / to /#key=... is a hash-only
 * change, the page does NOT reload, and module init never re-runs — without this listener
 * the handoff silently never lands and the operator sits at the key dialog with a valid
 * key in the address bar (production incident, migration day). */
try {
  window.addEventListener("hashchange", () => { applyHashHandoff() })
} catch { /* as above */ }
let refusedWithKey = false
export const auth = {
  get needed() { return needKey },
  /* true when the 401 arrived while a key was stored — meaning the key itself was refused
   * (rotated, revoked, or never valid here), not merely absent */
  get refusedKey() { return refusedWithKey },
  get key() { return apiKey },
  set(k: string) {
    refusedWithKey = false
    apiKey = k || null
    try { if (k) localStorage.setItem("radiance.key", k); else localStorage.removeItem("radiance.key") } catch { /* as above */ }
    needKey = false
    listeners.forEach((f) => f())
  },
  subscribe(f: () => void) { listeners.add(f); return () => { listeners.delete(f) } },
}

export class HttpError extends Error {
  status: number
  constructor(status: number, message: string) { super(message); this.status = status }
}

export async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const headers: Record<string, string> = { ...(init?.headers as Record<string, string> | undefined) }
  if (apiKey) headers.Authorization = "Bearer " + apiKey
  /* The engine mounts its API at the server root (/history, /v1, /admin) whatever path the
   * page itself was reached through — resolving against document.baseURI 404s every call when
   * the entry URL carries a trailing slash (/dashboard/ -> /dashboard/history). */
  const r = await fetch(new URL("/" + path.replace(/^\/+/, ""), location.origin), { cache: "no-store", ...init, headers })
  if (r.status === 401) {
    refusedWithKey = Boolean(apiKey)
    if (!needKey) { needKey = true; listeners.forEach((f) => f()) }
    throw new HttpError(401, "an API key is required")
  }
  if (!r.ok) {
    let msg = r.statusText
    try { const j = await r.json(); msg = j?.error?.message ?? msg } catch { /* not JSON */ }
    throw new HttpError(r.status, msg)
  }
  return (await r.json()) as T
}
export const withModel = (path: string, model: string) => path + (path.includes("?") ? "&" : "?") + "model=" + encodeURIComponent(model)
