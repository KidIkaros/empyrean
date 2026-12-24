// Empyrean Studio — Model Hub: hardware specs, Pre-Flight Physics Advisor,
// one-click Install / Convert / Measured Auto-Tune jobs, installed fleet, and HF discovery.
import { useEffect, useMemo, useRef, useState } from "react"
import {
  AlertTriangle,
  Check,
  Copy,
  Cpu,
  ExternalLink,
  Gauge,
  HardDrive,
  Loader2,
  MessageSquare,
  Search,
  Shield,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Square,
  Zap,
} from "lucide-react"
import { Panel, StateBadge } from "@/components/bits"
import { ModelActions } from "@/components/model-actions"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { fBytes, fNum } from "@/lib/format"
import {
  HUB_PRESETS,
  cancelOnboardJob,
  convertCommandFor,
  estimateFit,
  fetchOnboardPlan,
  fetchOnboardStatus,
  pullCommandFor,
  searchHuggingFace,
  startOnboardJob,
  storageLabel,
  storageTierOf,
  type HfRepoSummary,
  type OnboardJob,
  type OnboardPlan,
} from "@/lib/hub"
import { displayNameOf, hasOwnName } from "@/lib/names"
import { fleet as fleetScope, useScope } from "@/lib/store"
import { chatHref, hrefOf } from "@/lib/ui"
import { cn } from "@/lib/utils"

function CopyInline({ text, label }: { text: string; label: string }) {
  const [done, setDone] = useState(false)
  return (
    <Button
      size="xs"
      variant="outline"
      onClick={() => {
        const fin = () => {
          setDone(true)
          window.setTimeout(() => setDone(false), 1200)
        }
        if (navigator.clipboard?.writeText) navigator.clipboard.writeText(text).then(fin, fin)
        else fin()
      }}
    >
      {done ? <Check className="size-3 text-ok" /> : <Copy className="size-3" />}
      {done ? "Copied" : label}
    </Button>
  )
}

function verdictTone(v: string): string {
  if (v === "ALL-GPU" || v === "WHOLE" || v === "CONVERT-READY") return "border-ok/40 bg-ok/10 text-ok"
  if (v === "3-TIER-SSD") return "border-sky-500/40 bg-sky-500/10 text-sky-400"
  if (v === "HYBRID-RAM" || v === "TIERED" || v === "STRETCH-OFFLOAD") return "border-warn/40 bg-warn/10 text-warn"
  return "border-bad/40 bg-bad/10 text-bad"
}

export function HubPage() {
  const scope = useScope(fleetScope)
  const f = scope.live
  const models = useMemo(() => (f?.models ?? []).filter((m) => m.adapter !== true), [f?.models])
  const card = f?.cards?.[0]
  const vramTotal = card?.vram_bytes ?? 0
  const vramFree = card?.free_bytes ?? 0
  const hostBudget = f?.host?.budget_bytes ?? 0

  // Pre-flight advisor + job runner state
  const [target, setTarget] = useState("")
  const [planning, setPlanning] = useState(false)
  const [plan, setPlan] = useState<OnboardPlan | null>(null)
  const [planError, setPlanError] = useState<string | null>(null)
  const [job, setJob] = useState<OnboardJob | null>(null)
  const [jobActive, setJobActive] = useState(false)
  const [jobError, setJobError] = useState<string | null>(null)
  const logEndRef = useRef<HTMLDivElement | null>(null)

  // HF explorer state
  const [preset, setPreset] = useState(HUB_PRESETS[0].id)
  const [query, setQuery] = useState(HUB_PRESETS[0].query)
  const [results, setResults] = useState<HfRepoSummary[]>([])
  const [loading, setLoading] = useState(false)
  const [hfError, setHfError] = useState<string | null>(null)

  const refreshJob = () => {
    fetchOnboardStatus()
      .then((res) => {
        setJobActive(res.active)
        setJob(res.job)
      })
      .catch(() => {
        /* ignore transient polling errors */
      })
  }

  useEffect(() => {
    refreshJob()
  }, [])

  useEffect(() => {
    if (!jobActive) return
    const timer = window.setInterval(refreshJob, 1500)
    return () => window.clearInterval(timer)
  }, [jobActive])

  useEffect(() => {
    if (jobActive) logEndRef.current?.scrollIntoView({ block: "end" })
  }, [job?.lines.length, jobActive])

  const analyzeTarget = async (rawTarget?: string) => {
    const t = (rawTarget ?? target).trim()
    if (!t) return
    setTarget(t)
    setPlanning(true)
    setPlanError(null)
    setPlan(null)
    try {
      const p = await fetchOnboardPlan(t)
      setPlan(p)
    } catch (e) {
      setPlanError(e instanceof Error ? e.message : String(e))
    } finally {
      setPlanning(false)
    }
  }

  const launchJob = async (req: { mode: "add" | "tune" | "audit"; target: string; tune?: boolean; fast?: boolean; pack?: "auto" | "quick" | "agent" | "full" }) => {
    setJobError(null)
    try {
      const res = await startOnboardJob(req)
      setJobActive(res.active)
      setJob(res.job)
    } catch (e) {
      setJobError(e instanceof Error ? e.message : String(e))
    }
  }

  const runSearch = (q: string) => {
    const controller = new AbortController()
    setLoading(true)
    setHfError(null)
    searchHuggingFace(q, controller.signal)
      .then((rows) => {
        setResults(rows)
        setLoading(false)
      })
      .catch((e) => {
        if (e instanceof Error && e.name === "AbortError") return
        setHfError(e instanceof Error ? e.message : "Could not reach Hugging Face API.")
        setLoading(false)
      })
    return () => controller.abort()
  }

  useEffect(() => {
    return runSearch(query)
  }, [])

  const canInstall =
    plan &&
    plan.ok &&
    (plan.can_install ??
      !["BLOCKED-GFX1200", "REFUSED-FORMAT", "UNREACHABLE", "UNSUPPORTED-TARGET", "NEEDS-RECIPE", "GGUF-ONLY", "GGUF-LIMITED"].includes(plan.verdict))
  const isHardBlocked = plan?.verdict === "BLOCKED-GFX1200" || plan?.verdict === "REFUSED-FORMAT"
  const installLabel =
    plan?.verdict === "3-TIER-SSD"
      ? "Install 3-Tier (VRAM+RAM+SSD) & Tune"
      : plan?.verdict === "STRETCH-OFFLOAD"
        ? "Install Anyway (Stretch) & Tune"
        : "Install & Measured Auto-Tune"

  return (
    <div className="flex flex-col gap-4 p-4 md:p-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold tracking-tight">Model Hub</h1>
          <p className="text-sm text-muted-foreground">
            Pre-flight physics check, one-click .rad install/convert, measured auto-tuning, and Hugging Face discovery.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2 rounded-lg border bg-card px-3 py-2 text-xs">
          <Cpu className="size-4 text-primary" />
          <span className="font-medium">{card?.name ?? "GPU"}</span>
          <span className="num text-muted-foreground">
            {vramTotal ? `${fBytes(vramFree)} free / ${fBytes(vramTotal)} VRAM` : "Connecting…"}
          </span>
          {hostBudget > 0 && <span className="num text-muted-foreground">· {fBytes(hostBudget)} RAM budget</span>}
        </div>
      </div>

      {/* Add & Auto-Tune Model (Pre-Flight Physics Advisor) */}
      <Panel
        title="Add, Convert & Measured Auto-Tune"
        description="Analyze any Hugging Face repo or local .rad before downloading — catches dense PCIe spills and blocked kernels upfront."
      >
        <div className="flex flex-col gap-3">
          <form
            className="flex flex-wrap gap-2"
            onSubmit={(e) => {
              e.preventDefault()
              void analyzeTarget()
            }}
          >
            <Input
              value={target}
              onChange={(e) => setTarget(e.target.value)}
              placeholder="e.g. StillDeadcode/muse-glimmer-30b-iq8r-dflash or /path/to/model.rad"
              className="min-w-64 flex-1 font-mono text-xs"
            />
            <Button type="submit" disabled={planning || !target.trim()}>
              {planning ? <Loader2 className="size-3.5 animate-spin" /> : <Sparkles className="size-3.5" />}
              Analyze Fit
            </Button>
          </form>

          {planError && (
            <div className="rounded-lg border border-bad/40 bg-bad/10 px-3 py-2 text-xs text-bad">
              Pre-flight check failed: {planError}
            </div>
          )}

          {plan && (
            <div className="flex flex-col gap-2.5 rounded-lg border bg-background/60 p-3.5 text-xs">
              <div className="flex flex-wrap items-center gap-2">
                <span className={cn("rounded-full border px-2.5 py-0.5 font-semibold", verdictTone(plan.verdict))}>
                  {plan.tier_label ?? plan.verdict}
                </span>
                <span className="font-mono text-foreground">{plan.target}</span>
                {plan.is_moe === true && <span className="rounded bg-primary/15 px-1.5 py-0.5 text-[10px] font-medium text-primary">MoE</span>}
                {plan.is_moe === false && <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] font-medium">Dense</span>}
                {plan.has_vision && <span className="rounded bg-muted px-1.5 py-0.5 text-[10px]">Vision</span>}
                {typeof plan.est_cold_load_s === "number" && (
                  <span className="num text-muted-foreground">~{plan.est_cold_load_s}s est. cold load</span>
                )}
              </div>

              <div className="text-sm text-foreground">{plan.summary}</div>

              {plan.est_tps_note && (
                <div className="text-muted-foreground">{plan.est_tps_note}</div>
              )}

              {plan.selected_recipe && (
                <div className="font-mono text-[11px] text-muted-foreground">
                  Fit-scored recipe: <span className="text-foreground">{plan.selected_recipe}</span>
                </div>
              )}

              {plan.security && (
                <div
                  className={cn(
                    "flex flex-col gap-1 rounded-md border px-2.5 py-2",
                    plan.security.status === "clean"
                      ? "border-ok/35 bg-ok/10 text-ok"
                      : plan.security.status === "danger"
                        ? "border-bad/40 bg-bad/10 text-bad"
                        : "border-warn/40 bg-warn/10 text-warn",
                  )}
                >
                  <div className="flex items-center gap-1.5 font-medium">
                    {plan.security.status === "clean" ? (
                      <ShieldCheck className="size-3.5 shrink-0" />
                    ) : (
                      <ShieldAlert className="size-3.5 shrink-0" />
                    )}
                    <span>Supply-Chain Shield: {plan.security.summary}</span>
                  </div>
                  {plan.security.findings && plan.security.findings.length > 0 && (
                    <ul className="ml-5 list-disc space-y-0.5 text-[11px]">
                      {plan.security.findings.map((fd, i) => (
                        <li key={i}>{fd}</li>
                      ))}
                    </ul>
                  )}
                </div>
              )}

              {plan.warnings && plan.warnings.length > 0 && (
                <div
                  className={cn(
                    "flex flex-col gap-1 rounded-md border p-2.5",
                    isHardBlocked ? "border-bad/30 bg-bad/10 text-bad" : "border-warn/30 bg-warn/10 text-warn",
                  )}
                >
                  {plan.warnings.map((w, i) => (
                    <div key={i} className="flex items-start gap-1.5">
                      <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
                      <span>{w}</span>
                    </div>
                  ))}
                </div>
              )}

              {canInstall && (
                <div className="flex flex-wrap gap-2 pt-1">
                  <Button
                    size="sm"
                    disabled={jobActive}
                    onClick={() => void launchJob({ mode: "add", target: plan.target, tune: true })}
                  >
                    <Gauge className="size-3.5" />
                    {installLabel}
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={jobActive}
                    onClick={() => void launchJob({ mode: "add", target: plan.target, tune: false })}
                  >
                    Install Only (Fast)
                  </Button>
                </div>
              )}
            </div>
          )}

          {jobError && (
            <div className="rounded-lg border border-bad/40 bg-bad/10 px-3 py-2 text-xs text-bad">{jobError}</div>
          )}

          {/* Live Job Runner Console */}
          {job && (
            <div className="flex flex-col gap-2 rounded-lg border bg-card p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2 text-xs">
                  {job.status === "running" && <Loader2 className="size-3.5 animate-spin text-primary" />}
                  <span className="font-medium">
                    {job.mode === "tune" ? "Measured Auto-Tune" : job.mode === "audit" ? "Security Audit" : "Install & Convert"}: {job.target}
                  </span>
                  <span
                    className={cn(
                      "rounded-full border px-2 py-0.5 text-[10px] font-medium uppercase",
                      job.status === "done"
                        ? "border-ok/40 bg-ok/10 text-ok"
                        : job.status === "running"
                          ? "border-primary/40 bg-primary/10 text-primary"
                          : "border-bad/40 bg-bad/10 text-bad",
                    )}
                  >
                    {job.status} · {job.stage}
                  </span>
                </div>
                {jobActive && (
                  <Button size="xs" variant="destructive" onClick={() => void cancelOnboardJob().then((r) => { setJobActive(r.active); setJob(r.job) })}>
                    <Square className="size-3" />
                    Cancel
                  </Button>
                )}
              </div>
              <pre className="max-h-60 overflow-y-auto rounded-md bg-background/80 p-2.5 font-mono text-[11px] leading-4 text-muted-foreground">
                {job.lines.length > 0 ? job.lines.join("\n") : "Starting…"}
                <div ref={logEndRef} />
              </pre>
            </div>
          )}
        </div>
      </Panel>

      {/* Installed Fleet */}
      <Panel
        title="Installed Fleet"
        description="Dynamic unpinned swapping. Click Measure & Tune to run rad-tune + interleaved A/B hill-climbing + ceiling smell test."
        flush
      >
        <Table>
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              <TableHead className="pl-4">Model</TableHead>
              <TableHead>State</TableHead>
              <TableHead>Storage</TableHead>
              <TableHead className="text-right">VRAM</TableHead>
              <TableHead className="text-right">Host</TableHead>
              <TableHead className="pr-4">Actions</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {models.map((m) => {
              const tier = storageTierOf(m)
              const ti = storageLabel(tier)
              const vramHeld = m.vram_bytes_by_card
                ? Object.values(m.vram_bytes_by_card).reduce((a, b) => a + b, 0)
                : m.vram_bytes_per_card ?? 0
              const hostHeld = (m.host_bytes ?? 0) + (m.host_pinned_bytes ?? 0)
              return (
                <TableRow key={m.id}>
                  <TableCell className="pl-4">
                    <a href={hrefOf(m.id)} className="font-medium hover:underline">
                      {displayNameOf(m)}
                    </a>
                    {hasOwnName(m) && (
                      <div className="num text-xs text-muted-foreground">{m.id}</div>
                    )}
                  </TableCell>
                  <TableCell>
                    <StateBadge state={m.state} doing={m.doing} progress={m.load_progress} />
                  </TableCell>
                  <TableCell>
                    <span
                      title={ti.hint}
                      className={cn(
                        "inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] font-medium",
                        tier === "nvme" ? "border-ok/40 bg-ok/10 text-ok" : "border-warn/40 bg-warn/10 text-warn",
                      )}
                    >
                      {tier === "nvme" ? <Zap className="size-3" /> : <HardDrive className="size-3" />}
                      {ti.label}
                    </span>
                  </TableCell>
                  <TableCell className="num text-right">{vramHeld > 0 ? fBytes(vramHeld) : "–"}</TableCell>
                  <TableCell className="num text-right">{hostHeld > 0 ? fBytes(hostHeld) : "–"}</TableCell>
                  <TableCell className="pr-4">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <ModelActions model={m} compact />
                      <Button
                        size="xs"
                        variant="outline"
                        disabled={jobActive}
                        title="Run rad-tune + interleaved A/B hill-climb + ceiling smell test"
                        onClick={() => void launchJob({ mode: "tune", target: m.id, fast: false })}
                      >
                        <Gauge className="size-3" />
                        Tune
                      </Button>
                      <Button
                        size="xs"
                        variant="ghost"
                        disabled={jobActive}
                        title="Run agent-safety security audit (uses NVIDIA/garak if installed, else quick pack)"
                        onClick={() => void launchJob({ mode: "audit", target: m.id, pack: "auto" })}
                      >
                        <Shield className="size-3" />
                        Audit
                      </Button>
                      <Button size="xs" variant="ghost" render={<a href={chatHref(m.id)} />}>
                        <MessageSquare className="size-3" />
                        Chat
                      </Button>
                    </div>
                  </TableCell>
                </TableRow>
              )
            })}
          </TableBody>
        </Table>
      </Panel>

      {/* Hugging Face Explorer */}
      <Panel
        title="Discover on Hugging Face"
        description="Honest Dense vs MoE fit estimates against your GPU. Click Analyze & Add to run the real pre-flight check."
      >
        <div className="flex flex-col gap-3">
          <div className="flex flex-wrap items-center gap-2">
            {HUB_PRESETS.map((p) => (
              <Button
                key={p.id}
                size="xs"
                variant={preset === p.id ? "default" : "outline"}
                onClick={() => {
                  setPreset(p.id)
                  setQuery(p.query)
                  runSearch(p.query)
                }}
              >
                {p.label}
              </Button>
            ))}
            <form
              className="ml-auto flex min-w-56 flex-1 gap-2 sm:max-w-xs"
              onSubmit={(e) => {
                e.preventDefault()
                setPreset("")
                runSearch(query)
              }}
            >
              <Input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Search Hugging Face…"
                className="h-8 text-xs"
              />
              <Button size="sm" type="submit" disabled={loading}>
                {loading ? <Loader2 className="size-3.5 animate-spin" /> : <Search className="size-3.5" />}
              </Button>
            </form>
          </div>

          {hfError ? (
            <div className="rounded-lg border border-warn/40 bg-warn/10 p-3 text-xs text-muted-foreground">
              Could not reach Hugging Face via Empyrean server ({hfError}). Installed fleet controls above still work offline.
            </div>
          ) : loading ? (
            <div className="flex items-center gap-2 py-8 text-xs text-muted-foreground">
              <Loader2 className="size-4 animate-spin text-primary" />
              Searching Hugging Face…
            </div>
          ) : results.length === 0 ? (
            <div className="py-6 text-xs text-muted-foreground">No matching models found.</div>
          ) : (
            <div className="grid gap-2 md:grid-cols-2">
              {results.map((r) => {
                const fit = estimateFit(r.id, vramTotal, hostBudget)
                return (
                  <div key={r.id} className="flex flex-col gap-2 rounded-lg border bg-background/50 p-3">
                    <div className="flex items-start justify-between gap-2">
                      <a
                        href={`https://huggingface.co/${r.id}`}
                        target="_blank"
                        rel="noreferrer"
                        className="flex min-w-0 items-center gap-1 font-medium text-sm hover:text-primary hover:underline"
                      >
                        <span className="truncate">{r.id}</span>
                        <ExternalLink className="size-3 shrink-0 opacity-60" />
                      </a>
                      <span
                        className={cn(
                          "shrink-0 rounded-full border px-2 py-0.5 text-[10px] font-medium",
                          fit.verdict === "gpu"
                            ? "border-ok/40 bg-ok/10 text-ok"
                            : fit.verdict === "three_tier"
                              ? "border-sky-500/40 bg-sky-500/10 text-sky-400"
                              : "border-warn/40 bg-warn/10 text-warn",
                        )}
                      >
                        {fit.label}
                      </span>
                    </div>
                    <div className="num flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
                      <span>{fit.note}</span>
                      <span>· {fNum(r.downloads)} dl</span>
                      <span>· {fNum(r.likes)} likes</span>
                      {r.isRad && <span className="rounded bg-primary/15 px-1.5 py-0.5 text-[10px] font-medium text-primary">.rad</span>}
                      {!r.isRad && r.isGguf && <span className="rounded bg-muted px-1.5 py-0.5 text-[10px]">GGUF</span>}
                    </div>
                    <div className="mt-auto flex flex-wrap gap-1.5 pt-1">
                      <Button size="xs" variant="default" onClick={() => void analyzeTarget(r.id)}>
                        <Sparkles className="size-3" />
                        Analyze &amp; Add
                      </Button>
                      <CopyInline text={pullCommandFor(r.id)} label="Copy CLI" />
                      {!r.isRad && <CopyInline text={convertCommandFor(r.id)} label="Copy convert" />}
                    </div>
                  </div>
                )
              })}
            </div>
          )}
        </div>
      </Panel>
    </div>
  )
}
