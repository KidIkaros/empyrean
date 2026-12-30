// Settings and Diagnostics: Power-user tuning sliders, Alpha Telemetry (Tester #1),
// memory sidecar status, server facts, session action log, and raw fleet JSON.
import { useCallback, useEffect, useMemo, useState } from "react"
import { Activity, Check, Copy, Database, Download, Loader2, RotateCcw, Send, ShieldCheck, SlidersHorizontal, Trash2 } from "lucide-react"
import { Panel } from "@/components/bits"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Slider } from "@/components/ui/slider"
import { Switch } from "@/components/ui/switch"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { actionLog, useActionVersion } from "@/lib/actions"
import { api } from "@/lib/api"
import { pollBackoff, useFetched } from "@/lib/fetched"
import { fBytes, fClock, fDur } from "@/lib/format"
import {
  diffModelDraft,
  formatMib,
  formatTelemetryDigest,
  minutesToTtlString,
  modelToDraft,
  ttlStringToMinutes,
  type ModelDraft,
  type ModelSettings,
  type TelemetryConfig,
  type TelemetrySummary,
} from "@/lib/settings"
import { fleet as fleetScope, useScope } from "@/lib/store"
import { dataCenterHref } from "@/lib/ui"

export function Settings() {
  const scope = useScope(fleetScope)
  useActionVersion()
  const live = scope.live
  const entries = [...actionLog()].reverse()

  return (
    <div className="flex flex-col gap-4 p-4 md:p-6">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-baseline gap-2">
          <h1 className="text-xl font-semibold tracking-tight">Settings &amp; Diagnostics</h1>
          <span className="text-xs text-muted-foreground">Live hot-reload · source fleet.yaml persistence · local alpha telemetry</span>
        </div>
        <Button size="sm" variant="outline" render={<a href={dataCenterHref} />}><Database className="size-3.5" />Open Data Center</Button>
      </div>

      <PowerUserSettingsPanel />
      <AlphaTelemetryPanel />

      <div className="grid gap-4 xl:grid-cols-2">
        <MemoryPanel />
        <Panel title="This server" description="Live engine runtime summary">
          <dl className="grid grid-cols-[9rem_1fr] gap-x-3 gap-y-2 text-sm">
            <dt className="text-muted-foreground">Version</dt>
            <dd className="font-mono text-xs leading-5">{live?.version ?? "–"}</dd>
            <dt className="text-muted-foreground">Uptime</dt>
            <dd>{live ? fDur(live.uptime_s) : "–"}</dd>
            <dt className="text-muted-foreground">Models configured</dt>
            <dd>{live?.models.filter((m) => m.adapter !== true).length ?? "–"}</dd>
            <dt className="text-muted-foreground">Auth posture</dt>
            <dd className="text-ok">Keyless on trusted networks (no lockouts)</dd>
            <dt className="text-muted-foreground">Page data</dt>
            <dd className="text-muted-foreground">Reads /history from memory — an open Studio tab costs the GPU nothing.</dd>
          </dl>
        </Panel>
      </div>

      <Panel title="Session action log" description="Every fleet action this browser fired, newest first — the server's log is the durable record" flush>
        {entries.length === 0 ? (
          <div className="px-4 py-6 text-sm text-muted-foreground">No load, park, unload, pin or unpin has been fired from this browser yet.</div>
        ) : (
          <div className="max-h-72 overflow-auto">
            <Table>
              <TableHeader className="sticky top-0 z-10 bg-card">
                <TableRow className="hover:bg-transparent">
                  <TableHead className="pl-4">Time</TableHead>
                  <TableHead>Model</TableHead>
                  <TableHead>Action</TableHead>
                  <TableHead>Outcome</TableHead>
                  <TableHead className="pr-4">Server&apos;s words</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {entries.map((e, i) => (
                  <TableRow key={e.at + ":" + i}>
                    <TableCell className="num pl-4 text-muted-foreground">{fClock(e.at / 1000, true)}</TableCell>
                    <TableCell className="font-medium">{e.model}</TableCell>
                    <TableCell>{e.action}</TableCell>
                    <TableCell>{e.ok ? <span className="text-ok">accepted</span> : <span className="text-bad">refused</span>}</TableCell>
                    <TableCell className="max-w-96 truncate pr-4 text-muted-foreground" title={e.message}>{e.message}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        )}
      </Panel>

      <RawFleetPanel />
    </div>
  )
}

type FleetSettingsData = {
  fleet_yaml?: string
  fleet_source_yaml?: string
  default_ttl?: string
  memory_configured?: boolean
  virtuals?: Array<{ id: string; members: string[] }>
  models?: ModelSettings[]
  telemetry?: TelemetryConfig
}

const TTL_PRESETS = [
  { value: "0", label: "Never (0)" },
  { value: "15m", label: "15m" },
  { value: "30m", label: "30m" },
  { value: "1h", label: "1h" },
  { value: "4h", label: "4h" },
]

const CTX_PRESETS = [
  { value: 32768, label: "32K" },
  { value: 65536, label: "64K" },
  { value: 131072, label: "128K" },
  { value: 196608, label: "192K" },
  { value: 262144, label: "256K" },
]

const KV_OPTIONS = ["bf16", "i8", "i6r", "i4r"] as const
const EFFORT_OPTIONS = [
  { value: "", label: "Auto" },
  { value: "low", label: "Low" },
  { value: "medium", label: "Med" },
  { value: "high", label: "High" },
  { value: "xhigh", label: "XHigh" },
] as const

function SliderRow({
  label,
  valueText,
  hint,
  value,
  min,
  max,
  step,
  disabled,
  onChange,
}: {
  label: string
  valueText: string
  hint?: string
  value: number
  min: number
  max: number
  step?: number
  disabled?: boolean
  onChange: (v: number) => void
}) {
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-baseline justify-between gap-2 text-xs">
        <span className="font-medium text-foreground">{label}</span>
        <span className="num font-mono text-foreground">{valueText}</span>
      </div>
      <Slider
        aria-label={label}
        value={value}
        min={min}
        max={max}
        step={step}
        disabled={disabled}
        onValueChange={onChange}
      />
      {hint && <div className="text-[11px] text-muted-foreground">{hint}</div>}
    </div>
  )
}

function PowerUserSettingsPanel() {
  const scope = useScope(fleetScope)
  const [data, setData] = useState<FleetSettingsData | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [status, setStatus] = useState<{ ok: boolean; msg: string } | null>(null)
  const [pickedModel, setPickedModel] = useState("")
  const [draft, setDraft] = useState<ModelDraft | null>(null)
  const [ttlSliderMin, setTtlSliderMin] = useState(0)
  const [copiedId, setCopiedId] = useState<string | null>(null)

  const refresh = useCallback(async () => {
    try {
      const d = await api<FleetSettingsData>("admin/settings")
      setData(d)
      setError(null)
      setTtlSliderMin(ttlStringToMinutes(d.default_ttl ?? "0"))
      return true
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : String(e))
      return false
    }
  }, [])

  useEffect(() => {
    let alive = true
    let timer: number | undefined
    let failures = 0
    const tick = () => {
      if (document.hidden) { timer = window.setTimeout(tick, 30000); return }
      void refresh().then((ok) => {
        if (!alive) return
        failures = ok ? 0 : failures + 1
        window.clearTimeout(timer)
        timer = window.setTimeout(tick, ok ? 30000 : pollBackoff(30000, failures))
      })
    }
    tick()
    return () => { alive = false; window.clearTimeout(timer) }
  }, [refresh])

  const models = data?.models ?? []
  const selectedId = pickedModel || models[0]?.id || ""
  const selectedModel = useMemo(
    () => models.find((m) => m.id === selectedId) ?? null,
    [models, selectedId],
  )

  useEffect(() => {
    if (selectedModel) setDraft(modelToDraft(selectedModel))
  }, [selectedModel])

  const pendingDiff = useMemo(
    () => (selectedModel && draft ? diffModelDraft(selectedModel, draft) : {}),
    [selectedModel, draft],
  )
  const pendingKeys = Object.keys(pendingDiff)
  const activeTtl = data?.default_ttl ?? "0"
  const activeTtlMin = ttlStringToMinutes(activeTtl)

  const residentSet = useMemo(() => {
    const s = new Set<string>()
    for (const m of scope.live?.models ?? []) {
      if (m.state === "resident") s.add(m.id)
    }
    return s
  }, [scope.live?.models])

  const applySetting = async (payload: Record<string, unknown>, label: string) => {
    setSaving(true)
    setStatus(null)
    try {
      const res = await api<{ ok: boolean; persisted_source?: boolean }>("admin/settings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      })
      const persisted = res.persisted_source ? " · saved to source fleet.yaml" : ""
      setStatus({ ok: true, msg: `Hot-reloaded: ${label}${persisted}` })
      void refresh()
    } catch (e) {
      setStatus({ ok: false, msg: e instanceof Error ? e.message : String(e) })
    } finally {
      setSaving(false)
    }
  }

  const copyAlias = (id: string) => {
    void navigator.clipboard?.writeText(id).then(() => {
      setCopiedId(id)
      window.setTimeout(() => setCopiedId((cur) => (cur === id ? null : cur)), 1400)
    })
  }

  return (
    <Panel
      title="Power-User Controls"
      description="Sliders validate through --check, hot-reload live, and mirror back to source fleet.yaml"
      action={
        <span className="inline-flex items-center gap-1.5 rounded-full border bg-muted/40 px-2.5 py-0.5 text-[11px] text-muted-foreground">
          <SlidersHorizontal className="size-3" />
          {pendingKeys.length > 0 ? `${pendingKeys.length} unsaved` : "in sync"}
        </span>
      }
    >
      {error && (
        <div className="mb-3 text-xs text-bad">
          {data ? `Showing the last settings — refresh failed: ${error}. Retrying with backoff…` : `Could not load settings: ${error}`}
        </div>
      )}
      {!data && !error && <div className="text-sm text-muted-foreground">Loading fleet settings…</div>}
      {data && (
        <div className="flex flex-col gap-5 text-sm">
          {/* Idle Auto-Unload TTL */}
          <div className="flex flex-col gap-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <div className="font-medium">Idle auto-unload TTL</div>
                <div className="text-xs text-muted-foreground">
                  Set to Never (0) so loaded models stay warm until you unload or swap them.
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                {TTL_PRESETS.map((p) => (
                  <Button
                    key={p.value}
                    size="sm"
                    variant={activeTtl === p.value ? "default" : "outline"}
                    disabled={saving}
                    onClick={() => void applySetting({ default_ttl: p.value }, `default_ttl = ${p.value}`)}
                  >
                    {p.label}
                  </Button>
                ))}
              </div>
            </div>
            <div className="flex items-center gap-3">
              <Slider
                aria-label="Idle auto-unload TTL minutes"
                value={ttlSliderMin}
                min={0}
                max={240}
                step={15}
                disabled={saving}
                onValueChange={setTtlSliderMin}
                className="flex-1"
              />
              <span className="num w-20 text-right font-mono text-xs text-muted-foreground">
                {ttlSliderMin === 0 ? "Never" : minutesToTtlString(ttlSliderMin)}
              </span>
              {ttlSliderMin !== activeTtlMin && (
                <Button
                  size="sm"
                  disabled={saving}
                  onClick={() => {
                    const v = minutesToTtlString(ttlSliderMin)
                    void applySetting({ default_ttl: v }, `default_ttl = ${v}`)
                  }}
                >
                  Apply TTL
                </Button>
              )}
            </div>
          </div>

          {/* Per-Model Tuning Sliders */}
          {models.length > 0 && selectedModel && draft && (
            <div className="flex flex-col gap-4 border-t pt-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <div className="font-medium">Per-model tuning sliders</div>
                  <div className="text-xs text-muted-foreground">
                    Dial context, VRAM/RAM pools, speculation, MoE pinning, and sampling defaults — batch-apply once.
                  </div>
                </div>
                <select
                  value={selectedId}
                  onChange={(e) => setPickedModel(e.target.value)}
                  aria-label="Select model for power-user tuning"
                  className="h-9 min-w-64 rounded-lg border border-input bg-transparent px-3 text-xs font-medium outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 dark:bg-input/30"
                >
                  {models.map((m) => (
                    <option key={m.id} value={m.id} className="bg-popover text-popover-foreground">
                      {residentSet.has(m.id) ? "● " : ""}{m.id} ({Math.round((m.max_model_len || 0) / 1024)}K · {m.kv_cache_dtype})
                    </option>
                  ))}
                </select>
              </div>

              <div className="grid gap-4 lg:grid-cols-2">
                {/* Memory, Context & Cache */}
                <div className="flex flex-col gap-4 rounded-xl border bg-muted/20 p-4">
                  <div className="flex items-center justify-between text-xs font-semibold tracking-wide text-muted-foreground uppercase">
                    <span>Context, Memory &amp; Cache</span>
                    <span className="font-mono normal-case">{selectedModel.placement || "auto"}</span>
                  </div>

                  <div className="flex flex-col gap-2">
                    <SliderRow
                      label="Context window (max-model-len)"
                      valueText={`${Math.round(draft.max_model_len / 1024)}K (${draft.max_model_len})`}
                      hint="Reconnect Hermes after changing so its context cache refreshes."
                      value={draft.max_model_len}
                      min={8192}
                      max={262144}
                      step={8192}
                      disabled={saving}
                      onChange={(v) => setDraft({ ...draft, max_model_len: v })}
                    />
                    <div className="flex flex-wrap gap-1.5">
                      {CTX_PRESETS.map((p) => (
                        <Button
                          key={p.value}
                          size="sm"
                          variant={draft.max_model_len === p.value ? "default" : "outline"}
                          className="h-6 px-2 text-[11px]"
                          disabled={saving}
                          onClick={() => setDraft({ ...draft, max_model_len: p.value })}
                        >
                          {p.label}
                        </Button>
                      ))}
                    </div>
                  </div>

                  <SliderRow
                    label="GPU memory claim (gpu-memory-mib)"
                    valueText={formatMib(draft.gpu_memory_mib, "Auto")}
                    hint="0 lets the broker auto-size; set manually for dense layer_offload tuning."
                    value={draft.gpu_memory_mib}
                    min={0}
                    max={16384}
                    step={256}
                    disabled={saving}
                    onChange={(v) => setDraft({ ...draft, gpu_memory_mib: v })}
                  />

                  <SliderRow
                    label="Host RAM pool (host-pool-mib)"
                    valueText={formatMib(draft.host_pool_mib, "0 (Auto/None)")}
                    hint="Pinned system RAM budget for spilled experts or layers."
                    value={draft.host_pool_mib}
                    min={0}
                    max={24576}
                    step={512}
                    disabled={saving}
                    onChange={(v) => setDraft({ ...draft, host_pool_mib: v })}
                  />

                  <SliderRow
                    label="Prefix cache (prefix-cache-mib)"
                    valueText={formatMib(draft.prefix_cache_mib, "Off")}
                    hint="Raise so agent system prompts never evict between turns."
                    value={draft.prefix_cache_mib}
                    min={0}
                    max={8192}
                    step={128}
                    disabled={saving}
                    onChange={(v) => setDraft({ ...draft, prefix_cache_mib: v })}
                  />

                  <SliderRow
                    label="Max concurrency (max-num-seqs)"
                    valueText={String(draft.max_num_seqs)}
                    hint="1 maximizes single-user context and decode headroom."
                    value={draft.max_num_seqs}
                    min={1}
                    max={8}
                    step={1}
                    disabled={saving}
                    onChange={(v) => setDraft({ ...draft, max_num_seqs: v })}
                  />

                  <div className="flex flex-col gap-1.5">
                    <span className="text-xs font-medium">KV cache dtype</span>
                    <div className="flex flex-wrap gap-1.5">
                      {KV_OPTIONS.map((kv) => (
                        <Button
                          key={kv}
                          size="sm"
                          variant={draft.kv_cache_dtype === kv ? "default" : "outline"}
                          className="h-7 px-3 font-mono text-xs"
                          disabled={saving}
                          onClick={() => setDraft({ ...draft, kv_cache_dtype: kv })}
                        >
                          {kv}
                        </Button>
                      ))}
                    </div>
                  </div>
                </div>

                {/* Speculation, MoE & Sampling */}
                <div className="flex flex-col gap-4 rounded-xl border bg-muted/20 p-4">
                  <div className="text-xs font-semibold tracking-wide text-muted-foreground uppercase">
                    Speculation, MoE &amp; Sampling Defaults
                  </div>

                  <SliderRow
                    label="Speculative draft tokens"
                    valueText={
                      draft.num_speculative_tokens < 0
                        ? "Auto (-1)"
                        : draft.num_speculative_tokens === 0
                          ? "Off (0)"
                          : `${draft.num_speculative_tokens} tok`
                    }
                    hint="-1 lets the plugin decide; 0 disables drafting; 15 for DFlash2 blocks."
                    value={draft.num_speculative_tokens}
                    min={-1}
                    max={15}
                    step={1}
                    disabled={saving}
                    onChange={(v) => setDraft({ ...draft, num_speculative_tokens: v })}
                  />

                  <SliderRow
                    label="MoE expert pin top"
                    valueText={`${Math.round(draft.expert_pin_top * 100)}% (${draft.expert_pin_top.toFixed(2)})`}
                    hint="Fraction of decode-hot experts pinned in VRAM (expert_tiered only)."
                    value={draft.expert_pin_top}
                    min={0}
                    max={1}
                    step={0.02}
                    disabled={saving}
                    onChange={(v) => setDraft({ ...draft, expert_pin_top: v })}
                  />

                  <SliderRow
                    label="Default temperature"
                    valueText={draft.temp.toFixed(2)}
                    hint="Lower (0.1–0.3) for strict coding; higher (0.7–1.0) for prose/reasoning."
                    value={draft.temp}
                    min={0}
                    max={2}
                    step={0.05}
                    disabled={saving}
                    onChange={(v) => setDraft({ ...draft, temp: v })}
                  />

                  <SliderRow
                    label="Default top-p"
                    valueText={draft.top_p.toFixed(2)}
                    value={draft.top_p}
                    min={0.05}
                    max={1}
                    step={0.05}
                    disabled={saving}
                    onChange={(v) => setDraft({ ...draft, top_p: v })}
                  />

                  <SliderRow
                    label="Default top-k"
                    valueText={draft.top_k === 0 ? "Auto (0)" : String(draft.top_k)}
                    value={draft.top_k}
                    min={0}
                    max={128}
                    step={4}
                    disabled={saving}
                    onChange={(v) => setDraft({ ...draft, top_k: v })}
                  />

                  <div className="flex flex-col gap-1.5">
                    <span className="text-xs font-medium">Default reasoning effort</span>
                    <div className="flex flex-wrap gap-1.5">
                      {EFFORT_OPTIONS.map((opt) => (
                        <Button
                          key={opt.value || "auto"}
                          size="sm"
                          variant={draft.reasoning_effort === opt.value ? "default" : "outline"}
                          className="h-7 px-2.5 text-xs"
                          disabled={saving}
                          onClick={() => setDraft({ ...draft, reasoning_effort: opt.value })}
                        >
                          {opt.label}
                        </Button>
                      ))}
                    </div>
                  </div>
                </div>
              </div>

              {/* Batch Apply Bar */}
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border bg-card px-3.5 py-2.5">
                <div className="min-w-0 text-xs text-muted-foreground">
                  {pendingKeys.length === 0 ? (
                    <span>All sliders match live configuration for <code className="font-mono text-foreground">{selectedId}</code>.</span>
                  ) : (
                    <span>
                      Pending for <code className="font-mono text-foreground">{selectedId}</code>:{" "}
                      <span className="font-mono text-foreground">
                        {pendingKeys.map((k) => `${k}=${String(pendingDiff[k])}`).join(", ")}
                      </span>
                    </span>
                  )}
                </div>
                <div className="flex items-center gap-2">
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={saving || pendingKeys.length === 0}
                    onClick={() => setDraft(modelToDraft(selectedModel))}
                  >
                    <RotateCcw className="size-3.5" />
                    Reset
                  </Button>
                  <Button
                    size="sm"
                    disabled={saving || pendingKeys.length === 0}
                    onClick={() =>
                      void applySetting(
                        { model: selectedId, ...pendingDiff },
                        `${selectedId} (${pendingKeys.join(", ")})`,
                      )
                    }
                  >
                    {saving && <Loader2 className="size-3.5 animate-spin" />}
                    Apply &amp; Hot-Reload
                  </Button>
                </div>
              </div>
            </div>
          )}

          {/* Role Aliases */}
          {data.virtuals && data.virtuals.length > 0 && (
            <div className="flex flex-col gap-2 border-t pt-4">
              <div>
                <div className="font-medium">Virtual pools</div>
                <div className="text-xs text-muted-foreground">
                  These ids come from <span className="font-mono">fleet.yaml</span>. Fresh fleets have no role aliases — use a concrete model id from the fleet, or one of these pool ids when present, to reuse a warm model without a cold swap.
                </div>
              </div>
              <div className="flex flex-col divide-y rounded-lg border">
                {data.virtuals.map((v) => (
                  <div key={v.id} className="flex items-center justify-between gap-3 px-3 py-2 text-xs">
                    <div className="flex min-w-0 items-center gap-2">
                      <code className="shrink-0 rounded bg-muted px-1.5 py-0.5 font-medium">{v.id}</code>
                      <span className="truncate text-muted-foreground">{v.members.join(" → ")}</span>
                    </div>
                    <Button size="sm" variant="ghost" className="h-6 px-2 text-xs" onClick={() => copyAlias(v.id)}>
                      {copiedId === v.id ? <Check className="size-3 text-ok" /> : <Copy className="size-3" />}
                      {copiedId === v.id ? "Copied" : "Copy"}
                    </Button>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Status line */}
          {(saving || status) && (
            <div className={`flex items-center gap-2 text-xs ${status && !status.ok ? "text-bad" : status?.ok ? "text-ok" : "text-muted-foreground"}`}>
              {saving && <Loader2 className="size-3.5 animate-spin" />}
              {saving ? "Validating & hot-reloading fleet.yaml…" : status?.msg}
            </div>
          )}
        </div>
      )}
    </Panel>
  )
}

const FEEDBACK_TAGS = ["great", "slow", "context-limit", "oom", "ux-bug"] as const

function AlphaTelemetryPanel() {
  const [data, setData] = useState<TelemetrySummary | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [intervalDraft, setIntervalDraft] = useState<number>(60)
  const [fbTag, setFbTag] = useState<string>("great")
  const [fbModel, setFbModel] = useState<string>("")
  const [fbNote, setFbNote] = useState<string>("")
  const [copiedDigest, setCopiedDigest] = useState(false)
  const [confirmClear, setConfirmClear] = useState(false)
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null)

  const refresh = useCallback(async () => {
    try {
      const d = await api<TelemetrySummary>("admin/telemetry")
      setData(d)
      setIntervalDraft(d.config.sample_interval_s)
      setError(null)
      return true
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : String(e))
      return false
    }
  }, [])

  useEffect(() => {
    let alive = true
    let timer: number | undefined
    let failures = 0
    const tick = () => {
      if (document.hidden) { timer = window.setTimeout(tick, 15000); return }
      void refresh().then((ok) => {
        if (!alive) return
        failures = ok ? 0 : failures + 1
        window.clearTimeout(timer)
        timer = window.setTimeout(tick, ok ? 15000 : pollBackoff(15000, failures))
      })
    }
    tick()
    return () => { alive = false; window.clearTimeout(timer) }
  }, [refresh])

  const postTelemetry = async (payload: Record<string, unknown>, okMsg: string) => {
    setBusy(true)
    setMsg(null)
    try {
      await api("admin/telemetry", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      })
                          setMsg({ ok: true, text: okMsg })
      void refresh()
    } catch (e) {
      setMsg({ ok: false, text: e instanceof Error ? e.message : String(e) })
    } finally {
      setBusy(false)
    }
  }

  const copyDigest = () => {
    if (!data) return
    void navigator.clipboard?.writeText(formatTelemetryDigest(data)).then(() => {
      setCopiedDigest(true)
      window.setTimeout(() => setCopiedDigest(false), 1500)
    })
  }

  return (
    <Panel
      title="Alpha Telemetry (Tester #1)"
      description="Collects local performance, context, load/OOM, setting-change, and feedback data for next week's tuning pass"
      action={
        data ? (
          <div className="flex items-center gap-2.5">
            <span className="inline-flex items-center gap-1 rounded-full border border-ok/40 bg-ok/10 px-2.5 py-0.5 text-[11px] font-medium text-ok">
              <ShieldCheck className="size-3" />
              Local-only · no prompts/keys
            </span>
            <span className="font-mono text-xs text-muted-foreground">{data.config.tester_id}</span>
            <Switch
              checked={data.config.enabled}
              disabled={busy}
              aria-label="Toggle alpha telemetry collection"
              onCheckedChange={(checked) =>
                void postTelemetry({ enabled: checked }, checked ? "Alpha telemetry enabled" : "Alpha telemetry paused")
              }
            />
          </div>
        ) : null
      }
    >
      {error && (
        <div className="mb-3 text-xs text-bad">
          {data ? `Showing the last telemetry snapshot — refresh failed: ${error}. Retrying with backoff…` : `Could not load telemetry: ${error}`}
        </div>
      )}
      {!data && !error && <div className="text-sm text-muted-foreground">Loading telemetry summary…</div>}
      {data && (
        <div className="flex flex-col gap-4 text-sm">
          {/* KPI strip */}
          <div className="grid grid-cols-2 gap-3 md:grid-cols-5">
            <div className="rounded-lg border bg-muted/20 px-3 py-2">
              <div className="text-[11px] text-muted-foreground">Requests</div>
              <div className="num text-lg font-semibold">{data.window.requests}</div>
            </div>
            <div className="rounded-lg border bg-muted/20 px-3 py-2">
              <div className="text-[11px] text-muted-foreground">Output Tokens</div>
              <div className="num text-lg font-semibold">{data.window.total_output_tokens.toLocaleString()}</div>
            </div>
            <div className="rounded-lg border bg-muted/20 px-3 py-2">
              <div className="text-[11px] text-muted-foreground">Loads / Fails</div>
              <div className="num text-lg font-semibold">
                {data.window.loads} <span className={data.window.failures > 0 ? "text-bad" : "text-muted-foreground"}>/ {data.window.failures}</span>
              </div>
            </div>
            <div className="rounded-lg border bg-muted/20 px-3 py-2">
              <div className="text-[11px] text-muted-foreground">Events Logged</div>
              <div className="num text-lg font-semibold">{data.window.total_events}</div>
            </div>
            <div className="rounded-lg border bg-muted/20 px-3 py-2">
              <div className="text-[11px] text-muted-foreground">Log Size</div>
              <div className="num text-lg font-semibold">{fBytes(data.config.bytes)}</div>
            </div>
          </div>

          {/* Heartbeat Interval Slider */}
          <div className="flex flex-wrap items-center gap-3 rounded-lg border bg-muted/10 px-3 py-2">
            <Activity className="size-4 text-muted-foreground" />
            <span className="text-xs font-medium">Heartbeat interval</span>
            <Slider
              aria-label="Telemetry heartbeat interval seconds"
              value={intervalDraft}
              min={15}
              max={300}
              step={15}
              disabled={busy}
              onValueChange={setIntervalDraft}
              className="max-w-64 flex-1"
            />
            <span className="num w-12 font-mono text-xs">{intervalDraft}s</span>
            {intervalDraft !== data.config.sample_interval_s && (
              <Button
                size="sm"
                className="h-7 text-xs"
                disabled={busy}
                onClick={() =>
                  void postTelemetry(
                    { sample_interval_s: intervalDraft },
                    `Heartbeat interval set to ${intervalDraft}s`,
                  )
                }
              >
                Save
              </Button>
            )}
            <span className="ml-auto truncate font-mono text-[11px] text-muted-foreground" title={data.config.path}>
              {data.config.path}
            </span>
          </div>

          {/* Per-Model Telemetry Table */}
          {data.models.length > 0 && (
            <div className="overflow-auto rounded-lg border">
              <Table>
                <TableHeader className="bg-muted/30">
                  <TableRow className="hover:bg-transparent">
                    <TableHead>Model</TableHead>
                    <TableHead className="text-right">Reqs</TableHead>
                    <TableHead className="text-right">Avg / P95 tok/s</TableHead>
                    <TableHead className="text-right">Avg TTFT</TableHead>
                    <TableHead className="text-right">Peak Ctx</TableHead>
                    <TableHead className="text-right">Draft Accept</TableHead>
                    <TableHead className="text-right">Loads / Fails</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {data.models.map((m) => (
                    <TableRow key={m.id}>
                      <TableCell className="font-mono text-xs font-medium">{m.id}</TableCell>
                      <TableCell className="num text-right">{m.requests}</TableCell>
                      <TableCell className="num text-right">{m.avg_decode_tps} / {m.p95_decode_tps}</TableCell>
                      <TableCell className="num text-right">{m.avg_ttft_s > 0 ? `${m.avg_ttft_s}s` : "–"}</TableCell>
                      <TableCell className="num text-right">{m.max_ctx_tokens > 0 ? m.max_ctx_tokens.toLocaleString() : "–"}</TableCell>
                      <TableCell className="num text-right">{m.avg_draft_accept_pct > 0 ? `${m.avg_draft_accept_pct}%` : "–"}</TableCell>
                      <TableCell className="num text-right">
                        {m.loads} / <span className={m.failures > 0 ? "text-bad" : ""}>{m.failures}</span>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}

          {/* Log Alpha Feedback Note */}
          <div className="flex flex-col gap-2 rounded-lg border bg-muted/15 p-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs font-semibold tracking-wide text-muted-foreground uppercase">Log Alpha Feedback Note</span>
              <div className="flex flex-wrap gap-1">
                {FEEDBACK_TAGS.map((tag) => (
                  <Button
                    key={tag}
                    size="sm"
                    variant={fbTag === tag ? "default" : "outline"}
                    className="h-6 px-2 text-[11px]"
                    onClick={() => setFbTag(tag)}
                  >
                    {tag}
                  </Button>
                ))}
              </div>
            </div>
            <div className="flex flex-wrap gap-2">
              <Input
                value={fbModel}
                onChange={(e) => setFbModel(e.target.value)}
                placeholder="Model (optional)"
                className="h-8 w-48 font-mono text-xs"
              />
              <Input
                value={fbNote}
                onChange={(e) => setFbNote(e.target.value)}
                placeholder="e.g. Qwen 4 at 192K handled full repo review without compaction..."
                className="h-8 min-w-60 flex-1 text-xs"
                onKeyDown={(e) => {
                  if (e.key === "Enter" && fbNote.trim()) {
                    void postTelemetry(
                      { feedback: { rating: fbTag === "great" ? "up" : "note", tag: fbTag, model: fbModel.trim(), note: fbNote.trim() } },
                      "Logged alpha feedback note",
                    )
                    setFbNote("")
                  }
                }}
              />
              <Button
                size="sm"
                className="h-8"
                disabled={busy || !fbNote.trim()}
                onClick={() => {
                  void postTelemetry(
                    { feedback: { rating: fbTag === "great" ? "up" : "note", tag: fbTag, model: fbModel.trim(), note: fbNote.trim() } },
                    "Logged alpha feedback note",
                  )
                  setFbNote("")
                }}
              >
                <Send className="size-3.5" />
                Log Note
              </Button>
            </div>
            {data.recent_feedback.length > 0 && (
              <div className="mt-1 flex max-h-32 flex-col gap-1 overflow-auto text-xs">
                {data.recent_feedback.slice(0, 6).map((f, i) => (
                  <div key={(f.iso ?? "") + i} className="flex items-baseline gap-2 rounded bg-background/60 px-2 py-1">
                    <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 font-mono text-[10px]">{f.tag ?? "note"}</span>
                    {f.model && <span className="shrink-0 font-mono text-[11px] text-muted-foreground">{f.model}</span>}
                    <span className="min-w-0 flex-1 truncate">{f.note}</span>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Export / Clear Bar */}
          <div className="flex flex-wrap items-center justify-between gap-2 border-t pt-3">
            <div className="flex flex-wrap items-center gap-2">
              <Button size="sm" variant="outline" render={<a href="/admin/telemetry/export" download />}>
                <Download className="size-3.5" />
                Export JSONL
              </Button>
              <Button size="sm" variant="outline" render={<a href="/admin/telemetry/export?format=summary" download />}>
                <Download className="size-3.5" />
                Weekly Report JSON
              </Button>
              <Button size="sm" variant="outline" onClick={copyDigest}>
                {copiedDigest ? <Check className="size-3.5 text-ok" /> : <Copy className="size-3.5" />}
                {copiedDigest ? "Copied Digest" : "Copy Digest"}
              </Button>
            </div>
            <div className="flex items-center gap-2">
              {msg && <span className={`text-xs ${msg.ok ? "text-ok" : "text-bad"}`}>{msg.text}</span>}
              {!confirmClear ? (
                <Button size="sm" variant="ghost" className="text-muted-foreground hover:text-bad" disabled={busy} onClick={() => setConfirmClear(true)}>
                  <Trash2 className="size-3.5" />
                  Clear Data
                </Button>
              ) : (
                <div className="flex items-center gap-1.5">
                  <Button
                    size="sm"
                    variant="destructive"
                    disabled={busy}
                    onClick={() => {
                      setConfirmClear(false)
                      void postTelemetry({ action: "clear" }, "Cleared local telemetry logs")
                    }}
                  >
                    Confirm Clear
                  </Button>
                  <Button size="sm" variant="ghost" onClick={() => setConfirmClear(false)}>Cancel</Button>
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </Panel>
  )
}

type MemoryStatus = {
  configured?: boolean
  url?: string
  reachable?: boolean
  stale?: boolean
  entries?: number
  messages?: number
  summaries?: number
  estimated_tokens?: number
  bytes?: number
  namespaces?: string[]
  error?: string
  operations?: Record<string, number | string>
  compactor_errors?: string[]
}

function MemoryPanel() {
  const { data, error } = useFetched<MemoryStatus>("/admin/memory", 15000)
  const configured = data?.configured === true
  const reachable = data?.reachable === true
  return (
    <Panel title="Long-term memory" description="The rad-memory sidecar this server augments chat with">
      <div className="flex flex-col gap-3 text-sm">
        <div className="flex items-center gap-2">
          <span className={`inline-flex size-2 rounded-full ${!configured ? "bg-muted-foreground" : reachable ? "bg-ok" : "bg-bad"}`} />
          {!data && !error && "Asking the server…"}
          {error && <span className="text-bad">{error}</span>}
          {data && !configured && "Not configured — chat is served stateless (server.memory-url in fleet.yaml enables it)"}
          {data && configured && reachable && (data.stale ? "Sidecar was reachable; this answer is a cached copy" : "Sidecar reachable — chat is memory-augmented")}
          {data && configured && !reachable && <span className="text-bad">Sidecar unreachable — serving without memory until it returns</span>}
        </div>
        {configured && data && (
          <dl className="grid grid-cols-[9rem_1fr] gap-x-3 gap-y-2 text-sm">
            <dt className="text-muted-foreground">Endpoint</dt>
            <dd className="font-mono text-xs leading-5">{data.url}</dd>
            {typeof data.entries === "number" && (
              <>
                <dt className="text-muted-foreground">Archive</dt>
                <dd>{data.entries} entries · {data.messages ?? 0} messages · {data.summaries ?? 0} summaries</dd>
              </>
            )}
            {data.namespaces && data.namespaces.length > 0 && (
              <>
                <dt className="text-muted-foreground">Namespaces</dt>
                <dd>{data.namespaces.join(", ")}</dd>
              </>
            )}
            {data.operations && (
              <>
                <dt className="text-muted-foreground">Activity</dt>
                <dd>
                  {Number(data.operations.augments ?? 0)} augmentations · {Number(data.operations.archives ?? 0)} archived answers
                </dd>
              </>
            )}
            {data.compactor_errors && data.compactor_errors.length > 0 && (
              <>
                <dt className="text-muted-foreground">Compactor</dt>
                <dd className="text-bad">{data.compactor_errors[data.compactor_errors.length - 1]}</dd>
              </>
            )}
          </dl>
        )}
        <p className="text-xs text-muted-foreground">
          Query or forget archived entries via <span className="font-mono">scripts/rad-memory ask|forget</span>.
        </p>
      </div>
    </Panel>
  )
}

function RawFleetPanel() {
  const scope = useScope(fleetScope)
  const [open, setOpen] = useState(false)
  return (
    <Panel
      title="Raw fleet state"
      description="The live object the overview draws, as JSON — for debugging, not for editing"
      action={<Button size="sm" variant="outline" onClick={() => setOpen(!open)}>{open ? "Hide" : "Show"}</Button>}
    >
      {open && (
        <pre className="max-h-96 overflow-auto rounded-lg bg-muted/50 p-3 text-[11px] leading-4">
          {scope.live ? JSON.stringify(scope.live, null, 2) : "no fleet object yet"}
        </pre>
      )}
    </Panel>
  )
}
