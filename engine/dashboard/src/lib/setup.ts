// Pure types & helpers for the Empyrean Studio Onboarding & Setup workspace.

export type SetupChecklist = {
  hardware_ok: boolean
  engine_healthy: boolean
  models_ready: boolean
  ttl_safe: boolean
  harness_wired: boolean
  telemetry_on: boolean
  completed: boolean
}

export type SetupGpu = {
  name?: string
  arch?: string
  vram_total_bytes?: number
  vram_free_bytes?: number
  vram_used_bytes?: number
  vram_total_gib?: number
  vram_free_gib?: number
  temp_c?: number | null
  power_w?: number | null
  sclk_mhz?: number | null
  mclk_mhz?: number | null
  busy?: number | null
}

export type SetupHarness = {
  id: string
  name: string
  kind: string
  detected: boolean
  auto_wire: boolean
  config_path: string
  wired: boolean
  current_url: string
  evidence: string[]
  snippet: string
}

export type SetupCatalogItem = {
  repo: string
  name: string
  role: string
  why: string
}

export type SetupInstalledModel = {
  id: string
  role: string
  placement: string
  max_model_len: number
  kv_cache_dtype: string
  ctx_upgrade_hint: number | null
}

export type SetupRemoteCommand = {
  label: string
  base_url: string
  command: string
}

export type SetupNotice = {
  level: "info" | "warn" | "bad"
  code: string
  message: string
}

export type SetupReport = {
  state: {
    completed: boolean
    completed_at: string
    wired_harnesses: string[]
    applied_defaults: boolean
  }
  hardware: {
    tier: string
    tier_id: string
    gpu: SetupGpu
    cpu_model: string
    cpu_cores: number
    ram_total_bytes: number
    ram_avail_bytes: number
    ram_total_gib: number
    ram_avail_gib: number
    swap_used_gib: number
    disk_free_gib: number
    has_kfd: boolean
    has_rocm: boolean
  }
  recommendations: {
    default_ttl: string
    kv_cache_dtype: string
    max_model_len_target: number
    host_headroom_mib: number
    telemetry_enabled: boolean
    starter_catalog: SetupCatalogItem[]
  }
  installed_models: SetupInstalledModel[]
  harnesses: SetupHarness[]
  model_sources: Array<{ id: string; name: string; path: string }>
  remote_commands: SetupRemoteCommand[]
  notices: SetupNotice[]
  default_ttl: string
  telemetry: { enabled: boolean; tester_id: string; events: number }
  checklist: SetupChecklist
}

export function readinessPercent(c: SetupChecklist): { done: number; total: number; pct: number } {
  const checks = [
    c.hardware_ok,
    c.engine_healthy,
    c.models_ready,
    c.ttl_safe,
    c.harness_wired,
    c.telemetry_on,
  ]
  const done = checks.filter(Boolean).length
  const total = checks.length
  return { done, total, pct: Math.round((done / total) * 100) }
}

export function pickPreferredBaseUrl(report: SetupReport): string {
  const mdns = report.remote_commands.find((r) => r.label.toLowerCase().includes("mdns"))
  if (mdns?.base_url) return mdns.base_url
  const first = report.remote_commands[0]
  if (first?.base_url) return first.base_url
  return `${location.origin}/v1`
}

/* Canonical model ids the setup page may wire a harness to. The fleet publishes canonical
 * ids only — no role aliases — so the choices come straight from the installed list. */
export function modelChoicesFor(models: Array<{ id: string }>): string[] {
  return Array.from(new Set(models.map((m) => m.id).filter((id) => id.length > 0)))
}

/* Keep the operator's pick when the fleet still serves it; otherwise fall back to the
 * first installed model, or the empty string when the fleet has none. */
export function pickDefaultModel(report: SetupReport | null, requested: string): string {
  const ids = report ? modelChoicesFor(report.installed_models) : []
  if (requested && ids.includes(requested)) return requested
  return ids[0] ?? ""
}

export function tierBadgeClass(tierId: string): string {
  if (tierId === "workstation" || tierId === "enthusiast")
    return "border-ok/40 bg-ok/10 text-ok"
  if (tierId === "sweet-spot")
    return "border-primary/40 bg-primary/10 text-primary"
  return "border-warn/40 bg-warn/10 text-warn"
}
