// Empyrean Studio — Unified Onboarding & Setup workspace.
// Hardware monitor, model & setting recommendations, local harness discovery/auto-wiring,
// remote workstation 1-liners, and live GPU smoke test.
import { useCallback, useEffect, useMemo, useState } from "react"
import {
  Check,
  CheckCircle2,
  Copy,
  Cpu,
  HardDrive,
  Loader2,
  Network,
  PlugZap,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  Thermometer,
  Zap,
} from "lucide-react"
import { Panel } from "@/components/bits"
import { Button } from "@/components/ui/button"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { api } from "@/lib/api"
import { pollBackoff } from "@/lib/fetched"
import {
  modelChoicesFor,
  pickDefaultModel,
  pickPreferredBaseUrl,
  readinessPercent,
  tierBadgeClass,
  type SetupReport,
} from "@/lib/setup"
import { chatHref, hubHref, settingsHref } from "@/lib/ui"

type WireResult = {
  ok: boolean
  dry_run: boolean
  base_url: string
  model: string
  results: Array<{ id: string; ok: boolean; config_path?: string; cleared_cache_entries?: number; message?: string }>
}

function CopyTextButton({ text, label = "Copy" }: { text: string; label?: string }) {
  const [done, setDone] = useState(false)
  return (
    <Button
      size="sm"
      variant="ghost"
      data-sakuga="copy"
      className="h-7 shrink-0 px-2 text-xs"
      onClick={() => {
        void navigator.clipboard?.writeText(text).then(() => {
          setDone(true)
          window.setTimeout(() => setDone(false), 1400)
        })
      }}
    >
      {done ? <Check className="size-3.5 text-ok" /> : <Copy className="size-3.5" />}
      {done ? "Copied" : label}
    </Button>
  )
}

export function SetupPage() {
  const [data, setData] = useState<SetupReport | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [selectedHarnesses, setSelectedHarnesses] = useState<string[]>([])
  const [pickedUrl, setPickedUrl] = useState("")
  const [pickedModel, setPickedModel] = useState("")
  const [localAux, setLocalAux] = useState(false)
  const [wireBusy, setWireBusy] = useState(false)
  const [wireResult, setWireResult] = useState<WireResult | null>(null)
  const [applyBusy, setApplyBusy] = useState(false)
  const [applyMsg, setApplyMsg] = useState<{ ok: boolean; text: string } | null>(null)
  const [smokeBusy, setSmokeBusy] = useState(false)
  const [smokeRes, setSmokeRes] = useState<{ ok: boolean; text: string } | null>(null)

  const refresh = useCallback(async () => {
    try {
      const d = await api<SetupReport>("admin/setup")
      setData(d)
      setError(null)
      setSelectedHarnesses((prev) =>
        prev.length > 0
          ? prev
          : d.harnesses.filter((h) => h.detected && h.auto_wire).map((h) => h.id),
      )
      setPickedUrl((prev) => prev || pickPreferredBaseUrl(d))
      setPickedModel((prev) => pickDefaultModel(d, prev))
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
      if (document.hidden) {
        timer = window.setTimeout(tick, 10000)
        return
      }
      void refresh().then((ok) => {
        if (!alive) return
        failures = ok ? 0 : failures + 1
        window.clearTimeout(timer)
        timer = window.setTimeout(tick, ok ? 10000 : pollBackoff(10000, failures))
      })
    }
    tick()
    return () => { alive = false; window.clearTimeout(timer) }
  }, [refresh])

  const urlChoices = useMemo(() => {
    if (!data) return []
    const out: Array<{ label: string; url: string }> = [
      { label: "Localhost (same machine)", url: `${location.origin}/v1` },
    ]
    for (const rc of data.remote_commands) {
      if (!out.some((x) => x.url === rc.base_url)) out.push({ label: rc.label, url: rc.base_url })
    }
    return out
  }, [data])

  const modelChoices = useMemo(() => {
    if (!data) return []
    return modelChoicesFor(data.installed_models)
  }, [data])

  const toggleHarness = (id: string) => {
    setSelectedHarnesses((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id],
    )
  }

  const runWire = async (dryRun: boolean) => {
    if (!selectedHarnesses.length) return
    const model = pickDefaultModel(data, pickedModel)
    if (!model) {
      setWireResult({
        ok: false,
        dry_run: dryRun,
        base_url: pickedUrl,
        model: "",
        results: [{ id: "wire", ok: false, message: "No models installed — add a model before wiring harnesses." }],
      })
      return
    }
    setWireBusy(true)
    setWireResult(null)
    try {
      const res = await api<WireResult>("admin/setup/wire", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          harnesses: selectedHarnesses,
          base_url: pickedUrl || `${location.origin}/v1`,
          model,
          local_aux: localAux,
          dry_run: dryRun,
        }),
      })
      setWireResult(res)
      if (!dryRun) refresh()
    } catch (e) {
      setWireResult({
        ok: false,
        dry_run: dryRun,
        base_url: pickedUrl,
        model,
        results: [{ id: "wire", ok: false, message: e instanceof Error ? e.message : String(e) }],
      })
    } finally {
      setWireBusy(false)
    }
  }

  const applyDefaults = async (markComplete: boolean) => {
    setApplyBusy(true)
    setApplyMsg(null)
    try {
      await api("admin/setup/apply", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          apply_ttl: true,
          enable_telemetry: true,
          mark_complete: markComplete,
        }),
      })
      setApplyMsg({
        ok: true,
        text: markComplete
          ? "Recommended defaults applied and setup marked complete."
          : "Applied recommended defaults (TTL = Never, Alpha Telemetry = ON).",
      })
      refresh()
    } catch (e) {
      setApplyMsg({ ok: false, text: e instanceof Error ? e.message : String(e) })
    } finally {
      setApplyBusy(false)
    }
  }

  const runSmokeTest = async () => {
    if (!data) return
    setSmokeBusy(true)
    setSmokeRes(null)
    const fastCandidate = data.installed_models[0]?.id
    if (!fastCandidate) {
      setSmokeRes({ ok: false, text: "No models installed — add a model before running the GPU smoke test." })
      return
    }
    const t0 = performance.now()
    try {
      const resp = await fetch("/v1/chat/completions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: fastCandidate,
          messages: [{ role: "user", content: "Reply with exactly: EMPYREAN_READY" }],
          max_tokens: 24,
          stream: false,
        }),
      })
      const dt = (performance.now() - t0) / 1000
      if (!resp.ok) {
        setSmokeRes({ ok: false, text: `HTTP ${resp.status} testing ${fastCandidate}: ${await resp.text()}` })
        return
      }
      const body = (await resp.json()) as {
        choices?: Array<{ message?: { content?: string; reasoning_content?: string } }>
        usage?: { completion_tokens?: number }
      }
      const outTok = body.usage?.completion_tokens ?? 0
      const tps = dt > 0 && outTok > 0 ? (outTok / dt).toFixed(1) : "–"
      const reply = (
        body.choices?.[0]?.message?.content ||
        body.choices?.[0]?.message?.reasoning_content ||
        "OK"
      )
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 60)
      setSmokeRes({
        ok: true,
        text: `GPU OK on ${fastCandidate}: ${dt.toFixed(2)}s wall · ${outTok} tok (${tps} tok/s incl. TTFT) · "${reply}"`,
      })
    } catch (e) {
      setSmokeRes({ ok: false, text: e instanceof Error ? e.message : String(e) })
    } finally {
      setSmokeBusy(false)
    }
  }

  if (error && !data) {
    return (
      <div className="p-6 text-sm text-bad">
        Could not load setup diagnostics: {error}
      </div>
    )
  }
  if (!data) {
    return (
      <div className="flex items-center gap-2 p-6 text-sm text-muted-foreground">
        <Loader2 className="size-4 animate-spin" />
        Scanning hardware, models, and local harnesses…
      </div>
    )
  }

  const ready = readinessPercent(data.checklist)
  const gpu = data.hardware.gpu
  const vramPct =
    gpu.vram_total_bytes && gpu.vram_total_bytes > 0
      ? Math.min(100, Math.round(((gpu.vram_used_bytes ?? 0) / gpu.vram_total_bytes) * 100))
      : 0

  return (
    <div className="flex flex-col gap-4 p-4 md:p-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="flex items-center gap-2 text-xl font-semibold tracking-tight">
            <Sparkles className="size-5 text-primary" />
            Onboarding &amp; Setup
          </h1>
          <p className="text-sm text-muted-foreground">
            Hardware-aware defaults, recommended models, local harness wiring, and remote workstation setup.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <span className={`inline-flex items-center rounded-full border px-2.5 py-1 text-xs font-medium ${tierBadgeClass(data.hardware.tier_id)}`}>
            {data.hardware.tier}
          </span>
          <Button size="sm" variant="outline" onClick={() => void refresh()}>
            <RefreshCw className="size-3.5" />
            Rescan
          </Button>
        </div>
      </div>

      {/* Readiness Progress Strip */}
      <Panel>
        <div className="flex flex-col gap-3">
          <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
            <span className="font-medium">
              System Readiness: {ready.done} / {ready.total} checks ({ready.pct}%)
            </span>
            {data.state.completed && (
              <span className="inline-flex items-center gap-1 text-xs font-medium text-ok">
                <CheckCircle2 className="size-3.5" />
                Setup completed
              </span>
            )}
          </div>
          <div className="h-2 overflow-hidden rounded-full bg-muted">
            <div
              className="h-full rounded-full bg-primary transition-all duration-300"
              style={{ width: `${ready.pct}%` }}
            />
          </div>
          <div className="flex flex-wrap gap-2 text-xs">
            {[
              ["Hardware & ROCm", data.checklist.hardware_ok],
              ["Engine Healthy", data.checklist.engine_healthy],
              ["Models Ready", data.checklist.models_ready],
              ["TTL Safe (Never)", data.checklist.ttl_safe],
              ["Harness Wired", data.checklist.harness_wired],
              ["Alpha Telemetry", data.checklist.telemetry_on],
            ].map(([label, ok]) => (
              <span
                key={String(label)}
                className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 ${
                  ok ? "border-ok/40 bg-ok/10 text-ok" : "border-border bg-muted/40 text-muted-foreground"
                }`}
              >
                {ok ? <Check className="size-3" /> : null}
                {String(label)}
              </span>
            ))}
          </div>
        </div>
      </Panel>

      {error && (
        <div className="rounded-lg border border-warn/40 bg-warn/10 px-3 py-2 text-xs text-warn">
          Showing the last setup scan — refresh failed: {error}. Retrying with backoff…
        </div>
      )}

      {/* First-run guidance when the starter fleet only has the placeholder entry */}
      {data.installed_models.length === 0 && (
        <div className="rounded-lg border border-primary/30 bg-primary/5 px-3 py-2.5 text-xs">
          <div className="font-medium text-foreground">First run: no models installed yet</div>
          <p className="mt-1 text-muted-foreground">
            The starter fleet only lists the placeholder entry. Add your first model with{" "}
            <code className="font-mono text-foreground">empyrean init</code> (guided onboarding) or{" "}
            <code className="font-mono text-foreground">empyrean add &lt;hf-repo-or-path&gt;</code>, or open the{" "}
            <a className="underline underline-offset-2" href={hubHref}>Model Hub</a>.
          </p>
        </div>
      )}

      {/* Notices */}
      {data.notices.length > 0 && (
        <div className="flex flex-col gap-2">
          {data.notices.map((n) => (
            <div
              key={n.code}
              className={`rounded-lg border px-3 py-2 text-xs ${
                n.level === "bad"
                  ? "border-bad/40 bg-bad/10 text-bad"
                  : n.level === "warn"
                    ? "border-warn/40 bg-warn/10 text-warn"
                    : "border-border bg-muted/30 text-muted-foreground"
              }`}
            >
              {n.message}
            </div>
          ))}
        </div>
      )}

      {/* Step 1: Hardware Monitor */}
      <Panel title="1. Hardware & Live Monitor" description="Detected live from ROCm/sysfs and /proc">
        <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-4">
          <div className="flex flex-col gap-1.5 rounded-xl border bg-muted/20 p-3.5">
            <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
              <Zap className="size-3.5 text-primary" />
              GPU Accelerator
            </div>
            <div className="text-sm font-semibold">{gpu.name || "Unknown GPU"}</div>
            <div className="num text-xs text-muted-foreground">
              {gpu.arch || "amdgpu"} · {gpu.vram_free_gib ?? 0} / {gpu.vram_total_gib ?? 0} GiB free
            </div>
            <div className="mt-1 h-1.5 overflow-hidden rounded-full bg-muted">
              <div className="h-full bg-primary" style={{ width: `${vramPct}%` }} />
            </div>
          </div>

          <div className="flex flex-col gap-1.5 rounded-xl border bg-muted/20 p-3.5">
            <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
              <Thermometer className="size-3.5 text-primary" />
              Thermals &amp; Power
            </div>
            <div className="num text-sm font-semibold">
              {gpu.temp_c != null ? `${gpu.temp_c} °C` : "–"} · {gpu.power_w != null ? `${gpu.power_w} W` : "–"}
            </div>
            <div className="num text-xs text-muted-foreground">
              SCLK {gpu.sclk_mhz ?? "–"} MHz · MCLK {gpu.mclk_mhz ?? "–"} MHz
            </div>
            <div className="num text-xs text-muted-foreground">
              Busy {gpu.busy != null ? `${Math.round(gpu.busy)}%` : "–"}
            </div>
          </div>

          <div className="flex flex-col gap-1.5 rounded-xl border bg-muted/20 p-3.5">
            <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
              <Cpu className="size-3.5 text-primary" />
              CPU &amp; System RAM
            </div>
            <div className="truncate text-sm font-semibold" title={data.hardware.cpu_model}>
              {data.hardware.cpu_model}
            </div>
            <div className="num text-xs text-muted-foreground">
              {data.hardware.cpu_cores} threads · {data.hardware.ram_avail_gib} / {data.hardware.ram_total_gib} GiB RAM free
            </div>
            <div className="num text-xs text-muted-foreground">
              Swap used: {data.hardware.swap_used_gib} GiB
            </div>
          </div>

          <div className="flex flex-col gap-1.5 rounded-xl border bg-muted/20 p-3.5">
            <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
              <HardDrive className="size-3.5 text-primary" />
              Storage &amp; Runtime
            </div>
            <div className="num text-sm font-semibold">{data.hardware.disk_free_gib} GiB free</div>
            <div className="flex flex-wrap gap-1.5 pt-1 text-[11px]">
              <span className={`rounded px-1.5 py-0.5 ${data.hardware.has_kfd ? "bg-ok/15 text-ok" : "bg-bad/15 text-bad"}`}>
                /dev/kfd {data.hardware.has_kfd ? "OK" : "missing"}
              </span>
              <span className={`rounded px-1.5 py-0.5 ${data.hardware.has_rocm ? "bg-ok/15 text-ok" : "bg-warn/15 text-warn"}`}>
                ROCm {data.hardware.has_rocm ? "OK" : "missing"}
              </span>
            </div>
          </div>
        </div>
      </Panel>

      {/* Step 2: Recommendations */}
      <Panel
        title="2. Recommendations (Settings & Models)"
        description={`Tuned for ${data.hardware.tier} — target ${Math.round(data.recommendations.max_model_len_target / 1024)}K ctx · KV ${data.recommendations.kv_cache_dtype} · TTL Never`}
        action={
          <Button size="sm" disabled={applyBusy} onClick={() => void applyDefaults(false)}>
            {applyBusy && <Loader2 className="size-3.5 animate-spin" />}
            Apply Recommended Defaults
          </Button>
        }
      >
        <div className="flex flex-col gap-4">
          {applyMsg && (
            <div className={`text-xs ${applyMsg.ok ? "text-ok" : "text-bad"}`}>{applyMsg.text}</div>
          )}

          <div className="grid gap-3 md:grid-cols-4">
            <div className="rounded-lg border bg-muted/15 px-3 py-2 text-xs">
              <div className="text-muted-foreground">Idle Unload TTL</div>
              <div className="font-mono font-medium">Never (0)</div>
            </div>
            <div className="rounded-lg border bg-muted/15 px-3 py-2 text-xs">
              <div className="text-muted-foreground">Recommended KV</div>
              <div className="font-mono font-medium">{data.recommendations.kv_cache_dtype}</div>
            </div>
            <div className="rounded-lg border bg-muted/15 px-3 py-2 text-xs">
              <div className="text-muted-foreground">Target Context</div>
              <div className="font-mono font-medium">{data.recommendations.max_model_len_target.toLocaleString()} tok</div>
            </div>
            <div className="rounded-lg border bg-muted/15 px-3 py-2 text-xs">
              <div className="text-muted-foreground">Alpha Telemetry</div>
              <div className="inline-flex items-center gap-1 font-mono font-medium text-ok">
                <ShieldCheck className="size-3" />
                {data.telemetry.enabled ? `ON (${data.telemetry.tester_id})` : "Recommended ON"}
              </div>
            </div>
          </div>

          {/* Starter catalog */}
          <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-4">
            {data.recommendations.starter_catalog.map((item) => (
              <div key={item.repo} className="flex flex-col justify-between gap-2 rounded-xl border bg-muted/15 p-3">
                <div>
                  <div className="text-sm font-semibold">{item.name}</div>
                  <div className="font-mono text-[10px] text-muted-foreground">{item.repo}</div>
                  <p className="mt-1.5 text-xs text-muted-foreground">{item.why}</p>
                </div>
                <div className="flex items-center justify-between pt-1">
                  <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[10px]">{item.role}</span>
                  <Button size="sm" variant="outline" className="h-6 px-2 text-[11px]" render={<a href={hubHref} />}>
                    Open Hub
                  </Button>
                </div>
              </div>
            ))}
          </div>

          {/* Installed models quick matrix */}
          {data.installed_models.length > 0 && (
            <div className="max-h-64 overflow-auto rounded-lg border">
              <Table>
                <TableHeader className="sticky top-0 bg-card">
                  <TableRow className="hover:bg-transparent">
                    <TableHead>Installed Model</TableHead>
                    <TableHead>Role</TableHead>
                    <TableHead>Placement</TableHead>
                    <TableHead className="text-right">Context</TableHead>
                    <TableHead className="text-right">Actions</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {data.installed_models.map((m) => (
                    <TableRow key={m.id}>
                      <TableCell className="font-mono text-xs font-medium">{m.id}</TableCell>
                      <TableCell><span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[10px]">{m.role}</span></TableCell>
                      <TableCell className="text-xs text-muted-foreground">{m.placement || "auto"}</TableCell>
                      <TableCell className="num text-right text-xs">
                        {Math.round((m.max_model_len || 0) / 1024)}K
                        {m.ctx_upgrade_hint ? (
                          <span className="ml-1 text-[10px] text-primary">
                            (→{Math.round(m.ctx_upgrade_hint / 1024)}K?)
                          </span>
                        ) : null}
                      </TableCell>
                      <TableCell className="text-right">
                        <div className="inline-flex gap-1">
                          <Button size="sm" variant="ghost" className="h-6 px-2 text-[11px]" render={<a href={chatHref(m.id)} />}>Chat</Button>
                          <Button size="sm" variant="ghost" className="h-6 px-2 text-[11px]" render={<a href={settingsHref} />}>Tune</Button>
                        </div>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
        </div>
      </Panel>

      {/* Step 3: Local & Remote Harnesses */}
      <Panel
        title="3. Local Harnesses & Remote Workstations"
        description="Auto-detects installed agent harnesses and writes Empyrean cleanly with automatic backups"
      >
        <div className="flex flex-col gap-4">
          <div className="flex flex-wrap items-center gap-3 rounded-lg border bg-muted/15 p-3 text-xs">
            <label className="flex items-center gap-2">
              <span className="text-muted-foreground">Endpoint</span>
              <select
                value={pickedUrl}
                onChange={(e) => setPickedUrl(e.target.value)}
                className="h-8 rounded-md border border-input bg-background px-2 font-mono text-xs"
              >
                {urlChoices.map((u) => (
                  <option key={u.url} value={u.url}>{u.label} — {u.url}</option>
                ))}
              </select>
            </label>
            <label className="flex items-center gap-2">
              <span className="text-muted-foreground">Default Model</span>
              <select
                value={pickedModel}
                onChange={(e) => setPickedModel(e.target.value)}
                disabled={modelChoices.length === 0}
                className="h-8 rounded-md border border-input bg-background px-2 font-mono text-xs"
              >
                {modelChoices.length === 0 ? (
                  <option value="">No models installed</option>
                ) : (
                  modelChoices.map((id) => (
                    <option key={id} value={id}>{id}</option>
                  ))
                )}
              </select>
            </label>
            <label className="flex items-center gap-1.5 text-muted-foreground">
              <input
                type="checkbox"
                checked={localAux}
                onChange={(e) => setLocalAux(e.target.checked)}
                className="accent-primary"
              />
              Wire local aux compression
            </label>
          </div>

          <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
            {data.harnesses.map((h) => {
              const checked = selectedHarnesses.includes(h.id)
              return (
                <div
                  key={h.id}
                  className={`flex flex-col justify-between gap-2 rounded-xl border p-3.5 text-xs ${
                    h.detected ? "bg-muted/20" : "bg-muted/5 opacity-65"
                  }`}
                >
                  <div className="flex items-start justify-between gap-2">
                    <label className="flex items-center gap-2 font-medium text-foreground">
                      {h.auto_wire ? (
                        <input
                          type="checkbox"
                          checked={checked}
                          disabled={!h.detected || wireBusy}
                          onChange={() => toggleHarness(h.id)}
                          className="accent-primary"
                        />
                      ) : (
                        <PlugZap className="size-3.5 text-muted-foreground" />
                      )}
                      <span>{h.name}</span>
                    </label>
                    <div className="flex items-center gap-1">
                      {h.wired ? (
                        <span className="rounded bg-ok/15 px-1.5 py-0.5 text-[10px] font-medium text-ok">Wired</span>
                      ) : h.detected ? (
                        <span className="rounded bg-primary/15 px-1.5 py-0.5 text-[10px] font-medium text-primary">Detected</span>
                      ) : (
                        <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">Not found</span>
                      )}
                    </div>
                  </div>
                  <div className="truncate font-mono text-[10px] text-muted-foreground" title={h.config_path}>
                    {h.config_path}
                  </div>
                  {h.wired && h.current_url ? (
                    <div className="truncate font-mono text-[10px] text-ok">{h.current_url}</div>
                  ) : null}
                  {!h.auto_wire && h.detected && (
                    <div className="flex items-center justify-between gap-2 rounded bg-background/70 px-2 py-1">
                      <code className="truncate font-mono text-[10px]">{h.snippet}</code>
                      <CopyTextButton text={h.snippet} label="Copy" />
                    </div>
                  )}
                </div>
              )
            })}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Button size="sm" variant="outline" disabled={wireBusy || !selectedHarnesses.length} onClick={() => void runWire(true)}>
              Preview Changes (Dry-Run)
            </Button>
            <Button size="sm" disabled={wireBusy || !selectedHarnesses.length} onClick={() => void runWire(false)}>
              {wireBusy && <Loader2 className="size-3.5 animate-spin" />}
              Wire Selected Harnesses ({selectedHarnesses.length})
            </Button>
          </div>

          {wireResult && (
            <div className="flex flex-col gap-1 rounded-lg border bg-muted/20 p-3 text-xs">
              {wireResult.results.map((r) => (
                <div key={r.id} className={r.ok ? "text-ok" : "text-bad"}>
                  <strong>{r.id}:</strong> {r.message}
                  {r.cleared_cache_entries ? ` (cleared ${r.cleared_cache_entries} stale cache entries)` : ""}
                </div>
              ))}
            </div>
          )}

          {/* Remote Workstation 1-Liners */}
          {data.remote_commands.length > 0 && (
            <div className="flex flex-col gap-2 border-t pt-4">
              <div className="flex items-center gap-1.5 text-xs font-semibold tracking-wide text-muted-foreground uppercase">
                <Network className="size-3.5" />
                Connect Another Workstation (1-Liner)
              </div>
              {data.remote_commands.map((rc) => (
                <div key={rc.label} className="flex flex-wrap items-center gap-2 rounded-lg border bg-background/60 px-3 py-2 text-xs">
                  <span className="w-44 shrink-0 font-medium text-muted-foreground">{rc.label}</span>
                  <code className="min-w-0 flex-1 truncate font-mono text-[11px]">{rc.command}</code>
                  <CopyTextButton text={rc.command} />
                </div>
              ))}
            </div>
          )}

          {data.model_sources.length > 0 && (
            <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
              <span>Detected local model sources:</span>
              {data.model_sources.map((s) => (
                <span key={s.id} className="rounded border bg-muted/30 px-2 py-0.5 font-mono text-[11px]" title={s.path}>
                  {s.name}
                </span>
              ))}
            </div>
          )}
        </div>
      </Panel>

      {/* Step 4: Live Verification & Complete */}
      <Panel title="4. Verify & Complete" description="Run a real prompt through your GPU to verify everything end-to-end">
        <div className="flex flex-wrap items-center gap-3">
          <Button
            size="sm"
            variant="outline"
            disabled={smokeBusy || data.installed_models.length === 0}
            title={data.installed_models.length === 0 ? "Install a model first — see First run above" : undefined}
            onClick={() => void runSmokeTest()}
          >
            {smokeBusy ? <Loader2 className="size-3.5 animate-spin" /> : <Zap className="size-3.5" />}
            Run Live GPU Test
          </Button>
          <Button size="sm" disabled={applyBusy} onClick={() => void applyDefaults(true)}>
            <CheckCircle2 className="size-3.5" />
            Complete Setup
          </Button>
          {smokeRes && (
            <span className={`text-xs ${smokeRes.ok ? "text-ok" : "text-bad"}`}>{smokeRes.text}</span>
          )}
        </div>
      </Panel>
    </div>
  )
}
