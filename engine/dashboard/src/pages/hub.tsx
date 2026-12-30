// Empyrean Studio — Model Hub: explore all of Hugging Face with conversion
// confidence, one-click install/tune jobs, and the local library. The analysis
// loop lives in a dialog so feedback is always where the click happened.
import { useEffect, useMemo, useRef, useState } from "react"
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Cpu,
  ExternalLink,
  Eye,
  Flame,
  FolderSearch,
  Gauge,
  HardDrive,
  Loader2,
  MessageSquare,
  PackageOpen,
  RefreshCw,
  Search,
  Shield,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Square,
  X,
  Zap,
} from "lucide-react"
import { Panel, StateBadge } from "@/components/bits"
import { ModelActions } from "@/components/model-actions"
import { AutoTuneButton } from "@/components/tune-action"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { pollBackoff } from "@/lib/fetched"
import { fBytes, fNum } from "@/lib/format"
import {
  DEFAULT_SEARCH,
  HUB_LANES,
  PIPELINE_TAGS,
  SORTS,
  cancelOnboardJob,
  estimateFit,
  fetchOnboardPlan,
  fetchOnboardStatus,
  fetchRepoDetail,
  fetchXrayScan,
  installedMatchFor,
  pullCommandFor,
  scanLocalLibrary,
  searchHuggingFace,
  startOnboardJob,
  storageLabel,
  storageTierOf,
  supportsHostKv,
  type HfRepoDetail,
  type HfRepoSummary,
  type HfSearchParams,
  type LocalScanResult,
  type OnboardJob,
  type OnboardPlan,
  type TuningOutlook,
  type XrayScanResult,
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
      data-sakuga="copy"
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

const HUB_TABS = ["explore", "installs", "library"]
function hubTabFromHash(): string {
  if (typeof window === "undefined") return "explore"
  const match = /[?&]tab=([a-z]+)/.exec(window.location.hash)
  return match && HUB_TABS.includes(match[1]) ? match[1] : "explore"
}

function verdictTone(v: string): string {
  if (v === "ALL-GPU" || v === "WHOLE" || v === "CONVERT-READY") return "border-ok/40 bg-ok/10 text-ok"
  if (v === "3-TIER-SSD") return "border-sky-500/40 bg-sky-500/10 text-sky-400"
  if (v === "HYBRID-RAM" || v === "TIERED" || v === "STRETCH-OFFLOAD") return "border-warn/40 bg-warn/10 text-warn"
  return "border-bad/40 bg-bad/10 text-bad"
}

function conversionTone(path?: string): string {
  if (path === "prebuilt-rad") return "border-ok/40 bg-ok/10 text-ok"
  if (path === "recipe-covered") return "border-primary/40 bg-primary/10 text-primary"
  if (path === "gguf-convert") return "border-sky-500/40 bg-sky-500/10 text-sky-400"
  if (path === "convert-unknown-arch") return "border-warn/40 bg-warn/10 text-warn"
  return "border-bad/40 bg-bad/10 text-bad"
}

function conversionLabel(path?: string): string {
  switch (path) {
    case "prebuilt-rad": return "Ready .rad — zero conversion"
    case "recipe-covered": return "Recipe-covered conversion"
    case "gguf-convert": return "GGUF — convertible"
    case "convert-unknown-arch": return "Convertible — untested family"
    default: return "No servable weights"
  }
}

function fitTone(verdict: string): string {
  if (verdict === "gpu") return "border-ok/40 bg-ok/10 text-ok"
  if (verdict === "three_tier") return "border-sky-500/40 bg-sky-500/10 text-sky-400"
  return "border-warn/40 bg-warn/10 text-warn"
}

/** checkpoint-health banner — the "is it WORTH installing" counterpart to the
 * conversion-fit physics. Proportional by design: FAIL/collapse screams, WARN is
 * compact amber (mainstream models WARN on norm-gammas as a family trait — crying
 * wolf would train operators to ignore it), clean is one green line, and every
 * failure degrades to a quiet unavailable note. */
function XrayHealthBanner({ scan }: { scan: XrayScanResult }) {
  if (!scan.ok) {
    return (
      <div className="rounded-md border border-dashed px-2.5 py-1.5 text-[11px] text-muted-foreground">
        checkpoint health scan unavailable{scan.error?.kind === "gated" ? " — repo is gated (needs an HF token)" : scan.error?.kind === "not_found" ? " — repo not found" : ""}; fit and conversion math above are unaffected.
      </div>
    )
  }
  const dead = scan.dead
  const deadPct = dead?.exact_dead_pct
  const worst = dead?.worst_layers?.[0]
  if (scan.verdict === "fail") {
    return (
      <div className="flex flex-col gap-1 rounded-md border border-bad/40 bg-bad/10 px-2.5 py-2 text-xs text-bad">
        <div className="flex items-center gap-1.5 font-medium">
          <AlertTriangle className="size-3.5 shrink-0" />
          <span>
            Checkpoint health: FAIL
            {deadPct != null && ` — ${deadPct.toFixed(2)}% dead neurons`}
            {worst?.dead_pct != null && worst.layer != null && ` (worst layer L${worst.layer}: ${worst.dead_pct.toFixed(1)}%)`}
          </span>
        </div>
        {(scan.verdict_reasons ?? []).slice(0, 3).map((r, i) => (
          <div key={i} className="ml-5 text-[11px] opacity-90">{r}</div>
        ))}
        <div className="ml-5 text-[11px] opacity-80">conversion will faithfully preserve the damage — consider a different checkpoint or quant.</div>
      </div>
    )
  }
  if (scan.verdict === "warn") {
    const warns = Object.entries(scan.health?.checks ?? {}).filter(([, c]) => c.status === "WARN" || c.status === "FAIL")
    return (
      <div className="flex flex-col gap-1 rounded-md border border-warn/35 bg-warn/10 px-2.5 py-1.5 text-xs">
        <div className="flex items-center gap-1.5 font-medium text-warn">
          <AlertTriangle className="size-3.5 shrink-0" />
          <span>
            Checkpoint health: notes
            {deadPct != null && deadPct > 0 && ` — ${deadPct.toFixed(2)}% dead neurons`}
            {worst?.dead_pct != null && worst.layer != null && worst.dead_pct >= 1 && ` (peak L${worst.layer}: ${worst.dead_pct.toFixed(1)}%)`}
          </span>
        </div>
        <div className="ml-5 flex flex-wrap gap-x-2 gap-y-0.5 text-[11px] text-muted-foreground">
          {warns.map(([name]) => (
            <span key={name} className="rounded bg-warn/10 px-1.5 py-0.5" title={(scan.health?.checks?.[name]?.reason) ?? ""}>{name}</span>
          ))}
          {scan.cached && <span className="opacity-70">· cached scan</span>}
        </div>
      </div>
    )
  }
  if (scan.verdict === "unmeasurable") {
    return (
      <div className="rounded-md border border-dashed px-2.5 py-1.5 text-[11px] text-muted-foreground">
        checkpoint health: dead neurons not measurable in this format{scan.format ? ` (${scan.format})` : ""} — other scans {scan.health?.overall_status === "PASS" ? "pass" : "above"}.
      </div>
    )
  }
  return (
    <div className="flex items-center gap-1.5 rounded-md border border-ok/35 bg-ok/10 px-2.5 py-1.5 text-[11px] text-ok">
      <ShieldCheck className="size-3.5 shrink-0" />
      <span>
        Checkpoint healthy — {dead?.measurable ? `${(deadPct ?? 0).toFixed(2)}% dead neurons, ` : ""}all forensic scans pass
        {dead?.layers_scanned != null && dead.layers_total != null && ` (${dead.layers_scanned}/${dead.layers_total} layers sampled)`}
        {scan.cached && " · cached scan"}
      </span>
    </div>
  )
}

/** the drill-down: everything fetched lazily for one repo — real sizes, format
 * variants, arch truth from config.json, recipe coverage, model card excerpt. */
function RepoDetailPanel({ detail, vramTotal, hostBudget, onAnalyze }: {
  detail: HfRepoDetail
  vramTotal: number
  hostBudget: number
  onAnalyze: () => void
}) {
  const isMoe = detail.arch.is_moe === true
  const fit = estimateFit(detail.id, vramTotal, hostBudget, detail.primary_weights_bytes, { isMoe: detail.arch.is_moe })
  return (
    <div className="flex flex-col gap-2.5 rounded-md border border-primary/25 bg-card/60 p-3 text-xs">
      <div className={cn("flex flex-wrap items-center gap-2 rounded-md border px-2.5 py-1.5 font-medium", conversionTone(detail.conversion.path))}>
        <PackageOpen className="size-3.5 shrink-0" />
        <span>{conversionLabel(detail.conversion.path)}</span>
        <span className="font-normal opacity-80">— {detail.conversion.note}</span>
      </div>

      <div className="num flex flex-wrap items-center gap-x-3 gap-y-1 text-muted-foreground">
        {detail.params_b != null && <span>{detail.params_b}B params</span>}
        {detail.arch.arch && <span>arch <span className="font-mono text-foreground">{detail.arch.arch}</span></span>}
        {detail.arch.layers != null && <span>{detail.arch.layers} layers</span>}
        {isMoe && detail.arch.experts != null && <span>{detail.arch.experts} experts</span>}
        {detail.arch.has_vision && <span className="text-foreground">vision tower</span>}
        {detail.primary_weights_bytes > 0 && <span>{fBytes(detail.primary_weights_bytes)} servable weights</span>}
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <span className={cn("rounded-full border px-2 py-0.5 text-[10px] font-medium", fitTone(fit.verdict))}>
          {fit.label}
        </span>
        <span className="num text-muted-foreground">{fit.note} · measured weights</span>
      </div>
      <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
        <span className="rounded-full border px-2 py-0.5" title="Auto-tune rejects candidates that leave less than 1.5 GiB VRAM free while loaded.">
          ≥1.5 GiB VRAM headroom
        </span>
        {supportsHostKv(detail.arch.arch) || supportsHostKv(detail.id) ? (
          <span className="rounded-full border border-primary/40 bg-primary/10 px-2 py-0.5 font-medium text-primary" title="Stream-capable architecture: auto-tune tests host-KV offload (kv-resident 32768) to free VRAM.">
            Host-KV capable
          </span>
        ) : null}
      </div>

      {(detail.rad_variants.length > 0 || detail.gguf_variants.length > 0 || detail.safetensors_bytes > 0) && (
        <div className="flex flex-col gap-1">
          {detail.rad_variants.slice(0, 4).map((v) => (
            <div key={v.path} className="num flex items-center gap-2 text-[11px]">
              <span className="rounded bg-primary/15 px-1.5 py-0.5 text-[10px] font-medium text-primary">.rad</span>
              <span className="truncate font-mono text-foreground">{v.path}</span>
              <span className="shrink-0 text-muted-foreground">{fBytes(v.size_bytes)}{v.quant ? ` · ${v.quant}` : ""}</span>
            </div>
          ))}
          {detail.rad_variants.length === 0 && detail.gguf_variants.slice(0, 4).map((v) => (
            <div key={v.path} className="num flex items-center gap-2 text-[11px]">
              <span className="rounded bg-muted px-1.5 py-0.5 text-[10px]">GGUF</span>
              <span className="truncate font-mono text-foreground">{v.path}</span>
              <span className="shrink-0 text-muted-foreground">{fBytes(v.size_bytes)}{v.quant ? ` · ${v.quant}` : ""}</span>
            </div>
          ))}
          {detail.rad_variants.length === 0 && detail.gguf_variants.length === 0 && detail.safetensors_bytes > 0 && (
            <div className="num text-[11px] text-muted-foreground">
              safetensors source — {fBytes(detail.safetensors_bytes)} across {detail.safetensors_shards} shard(s) before conversion
            </div>
          )}
        </div>
      )}

      {detail.conversion.recipes.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
          <span className="text-muted-foreground">recipes:</span>
          {detail.conversion.recipes.map((r) => (
            <span key={r.recipe} className="rounded bg-muted px-1.5 py-0.5 font-mono text-[10px]" title={r.needs_calibration ? "needs calibration Hessians" : "calibration-free"}>
              {r.recipe}{r.needs_calibration ? " †calib" : ""}
            </span>
          ))}
        </div>
      )}

      {detail.card_excerpt && (
        <pre className="max-h-36 overflow-y-auto whitespace-pre-wrap rounded-md bg-background/70 p-2 font-mono text-[10.5px] leading-4 text-muted-foreground">
          {detail.card_excerpt}
        </pre>
      )}

      <div className="flex flex-wrap gap-1.5 pt-0.5">
        <Button size="xs" variant="default" onClick={onAnalyze}>
          <Sparkles className="size-3" />
          Analyze &amp; Add
        </Button>
        <CopyInline text={pullCommandFor(detail.id)} label="Copy CLI" />
        <Button size="xs" variant="ghost" render={<a href={`https://huggingface.co/${detail.id}`} target="_blank" rel="noreferrer" />}>
          <ExternalLink className="size-3" />
          Open on HF
        </Button>
      </div>
    </div>
  )
}

/** the live job console — shared between the analyze dialog and the Installs tab. */
function JobConsole({ job, jobActive, onCancel, stale }: {
  job: OnboardJob
  jobActive: boolean
  onCancel: () => void
  stale?: boolean
}) {
  const logEndRef = useRef<HTMLDivElement | null>(null)
  useEffect(() => {
    if (jobActive) logEndRef.current?.scrollIntoView({ block: "end" })
  }, [job.lines.length, jobActive])
  return (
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
          <Button size="xs" variant="destructive" onClick={onCancel}>
            <Square className="size-3" />
            Cancel
          </Button>
        )}
      </div>
      {stale && jobActive && (
        <div className="text-[11px] text-warn">Job status is stale — refresh failed; retrying with backoff…</div>
      )}
      <pre className="max-h-60 overflow-y-auto rounded-md bg-background/80 p-2.5 font-mono text-[11px] leading-4 text-muted-foreground">
        {job.lines.length > 0 ? job.lines.join("\n") : "Starting…"}
        <div ref={logEndRef} />
      </pre>
    </div>
  )
}

/** projected auto-tune checks for this machine: measured bandwidth, depth benchmark,
 * VRAM headroom floor, host-KV eligibility, and a bandwidth ceiling when it applies. */
function TuningOutlookBlock({ outlook }: { outlook: TuningOutlook }) {
  const o = outlook
  const depthLabel = o.depth_tokens >= 1024 ? `${Math.round(o.depth_tokens / 1024)}K` : `${o.depth_tokens}`
  const headroomGib = Math.round((o.vram_headroom_floor_mib / 1024) * 10) / 10
  return (
    <div className="flex flex-col gap-1.5 rounded-md border border-primary/25 bg-primary/5 px-2.5 py-2">
      <div className="flex flex-wrap items-center gap-1.5 font-medium">
        <Gauge className="size-3.5 text-primary" />
        <span>Tuning outlook</span>
        {o.bandwidth_gbs != null && (
          <span className="num rounded-full border px-2 py-0.5 text-[10px] font-medium" title={o.bandwidth_source}>
            {o.bandwidth_measured ? "Measured" : "Spec"} {Math.round(o.bandwidth_gbs)} GB/s
          </span>
        )}
        <span className="rounded-full border px-2 py-0.5 text-[10px] font-medium" title="Decode is measured at working context; candidates that regress beyond the guard are rejected.">
          Depth {depthLabel} · {o.depth_regression_guard_pct}% gate
        </span>
        <span className="rounded-full border px-2 py-0.5 text-[10px] font-medium" title="Candidates must leave at least this much VRAM free while loaded.">
          ≥{headroomGib} GiB free
        </span>
        <span
          className={cn(
            "rounded-full border px-2 py-0.5 text-[10px] font-medium",
            o.host_kv.available ? "border-primary/40 bg-primary/10 text-primary" : "text-muted-foreground",
          )}
          title={o.host_kv.note}
        >
          {o.host_kv.available ? `Host-KV · ${o.host_kv.ring_tokens} ring` : "Host-KV not available"}
        </span>
      </div>
      {o.projected_decode_tps != null ? (
        <div className="num text-[11px] text-muted-foreground">
          Projected decode ceiling: <span className="font-medium text-foreground">~{Math.round(o.projected_decode_tps)} tok/s</span>
          {o.bandwidth_gbs != null ? ` at ${Math.round(o.bandwidth_gbs)} GB/s` : ""}
          {o.projected_note ? ` — ${o.projected_note}` : ""}
        </div>
      ) : o.projected_note ? (
        <div className="text-[11px] text-muted-foreground">{o.projected_note}</div>
      ) : null}
      <div className="flex flex-col gap-0.5 text-[11px] text-muted-foreground">
        {o.checks.map((c, i) => (
          <div key={i}>· {c}</div>
        ))}
      </div>
    </div>
  )
}

/** the plan result inside the dialog — verdict, warnings, security, install actions. */
function PlanResult({ plan, jobActive, onInstall }: {
  plan: OnboardPlan
  jobActive: boolean
  onInstall: (tune: boolean) => void
}) {
  const canInstall =
    plan.ok &&
    (plan.can_install ??
      !["BLOCKED-GFX1200", "REFUSED-FORMAT", "UNREACHABLE", "UNSUPPORTED-TARGET", "NEEDS-RECIPE", "GGUF-ONLY", "GGUF-LIMITED"].includes(plan.verdict))
  const isHardBlocked = plan.verdict === "BLOCKED-GFX1200" || plan.verdict === "REFUSED-FORMAT"
  const installLabel =
    plan.verdict === "3-TIER-SSD"
      ? "Install 3-Tier (VRAM+RAM+SSD) & Tune"
      : plan.verdict === "STRETCH-OFFLOAD"
        ? "Install Anyway (Stretch) & Tune"
        : "Install & Measured Auto-Tune"
  return (
    <div className="flex flex-col gap-2.5 text-xs">
      <div className="flex flex-wrap items-center gap-2">
        <span className={cn("rounded-full border px-2.5 py-0.5 font-semibold", verdictTone(plan.verdict))}>
          {plan.tier_label ?? plan.verdict}
        </span>
        {plan.is_moe === true && <span className="rounded bg-primary/15 px-1.5 py-0.5 text-[10px] font-medium text-primary">MoE</span>}
        {plan.is_moe === false && <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] font-medium">Dense</span>}
        {plan.has_vision && <span className="rounded bg-muted px-1.5 py-0.5 text-[10px]">Vision</span>}
        {typeof plan.est_cold_load_s === "number" && (
          <span className="num text-muted-foreground">~{plan.est_cold_load_s}s est. cold load</span>
        )}
      </div>

      <div className="text-sm text-foreground">{plan.summary}</div>

      {plan.est_tps_note && <div className="text-muted-foreground">{plan.est_tps_note}</div>}

      {plan.tuning_outlook && <TuningOutlookBlock outlook={plan.tuning_outlook} />}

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
          <Button size="sm" disabled={jobActive} onClick={() => onInstall(true)}>
            <Gauge className="size-3.5" />
            {installLabel}
          </Button>
          <Button size="sm" variant="outline" disabled={jobActive} onClick={() => onInstall(false)}>
            Install Only (Fast)
          </Button>
        </div>
      )}
    </div>
  )
}

export function HubPage() {
  const scope = useScope(fleetScope)
  const f = scope.live
  const models = useMemo(() => (f?.models ?? []).filter((m) => m.adapter !== true), [f?.models])
  const card = f?.cards?.[0]
  const vramTotal = card?.vram_bytes ?? 0
  const vramFree = card?.free_bytes ?? 0
  const hostBudget = f?.host?.budget_bytes ?? 0

  // job runner state — shared between the dialog and the Installs tab
  const [job, setJob] = useState<OnboardJob | null>(null)
  const [jobActive, setJobActive] = useState(false)
  const [jobStale, setJobStale] = useState(false)
  const [jobError, setJobError] = useState<string | null>(null)

  // analyze dialog state — the one feedback loop, always where the click happened
  const [dialogOpen, setDialogOpen] = useState(false)
  const [dialogTarget, setDialogTarget] = useState("")
  const [planning, setPlanning] = useState(false)
  const [plan, setPlan] = useState<OnboardPlan | null>(null)
  const [planError, setPlanError] = useState<string | null>(null)
  const [manualTarget, setManualTarget] = useState("")
  const analysisSeq = useRef(0)

  // explorer state
  const [search, setSearch] = useState<HfSearchParams>({ ...DEFAULT_SEARCH })
  const [activeLane, setActiveLane] = useState<string>(HUB_LANES[0].id)
  const [results, setResults] = useState<HfRepoSummary[]>([])
  const [loading, setLoading] = useState(false)
  const [hfError, setHfError] = useState<string | null>(null)
  const [expanded, setExpanded] = useState<string | null>(null)
  const [details, setDetails] = useState<Record<string, HfRepoDetail | "loading" | "error">>({})
  const [xrayScans, setXrayScans] = useState<Record<string, XrayScanResult | "loading" | "error">>({})
  const [showAdvanced, setShowAdvanced] = useState(false)

  // local library state
  const [localScan, setLocalScan] = useState<LocalScanResult | null>(null)
  const [scanState, setScanState] = useState<"idle" | "loading" | "error">("idle")

  const [tab, setTab] = useState<string>(() => hubTabFromHash())

  useEffect(() => {
    const sync = () => setTab(hubTabFromHash())
    window.addEventListener("hashchange", sync)
    return () => window.removeEventListener("hashchange", sync)
  }, [])

  /* ---- job polling (backoff on error, stale note while a job is running) ---- */
  const refreshJob = () =>
    fetchOnboardStatus()
      .then((res) => {
        setJobActive(res.active)
        setJob(res.job)
        setJobStale(false)
        return true
      })
      .catch(() => {
        /* transient polling errors are noise — still mark the shown job status stale */
        setJobStale(true)
        return false
      })

  useEffect(() => {
    void refreshJob()
  }, [])

  useEffect(() => {
    if (!jobActive) return
    let alive = true
    let timer: number | undefined
    let failures = 0
    const schedule = (ms: number) => {
      window.clearTimeout(timer)
      if (alive) timer = window.setTimeout(tick, ms)
    }
    const tick = () => {
      if (!alive) return
      if (document.hidden) { schedule(1500); return }
      void refreshJob().then((ok) => {
        failures = ok ? 0 : failures + 1
        schedule(ok ? 1500 : pollBackoff(1500, failures))
      })
    }
    tick()
    return () => { alive = false; window.clearTimeout(timer) }
  }, [jobActive])

  /* ---- the analyze loop: open the dialog instantly, fill it as the plan lands ---- */
  const analyzeTarget = async (rawTarget: string) => {
    const t = rawTarget.trim()
    if (!t) return
    const seq = ++analysisSeq.current
    setDialogTarget(t)
    setDialogOpen(true)
    setPlanning(true)
    setPlanError(null)
    setPlan(null)
    try {
      const p = await fetchOnboardPlan(t)
      if (analysisSeq.current === seq) setPlan(p)
    } catch (e) {
      if (analysisSeq.current === seq) setPlanError(e instanceof Error ? e.message : String(e))
    } finally {
      if (analysisSeq.current === seq) setPlanning(false)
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

  const cancelJob = () => {
    void cancelOnboardJob().then((r) => {
      setJobActive(r.active)
      setJob(r.job)
    })
  }

  /* ---- explorer mechanics ---- */
  const runSearch = (params: HfSearchParams) => {
    const controller = new AbortController()
    setLoading(true)
    setHfError(null)
    searchHuggingFace(params, controller.signal)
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

  const applyLane = (laneId: string) => {
    const lane = HUB_LANES.find((l) => l.id === laneId)
    if (!lane) return
    const next: HfSearchParams = { ...DEFAULT_SEARCH, ...lane.search, limit: 24 }
    setActiveLane(laneId)
    setSearch(next)
    runSearch(next)
  }

  const submitSearch = () => {
    setActiveLane("")
    runSearch(search)
  }

  const loadMore = () => {
    const next = { ...search, limit: Math.min(search.limit + 24, 96) }
    setSearch(next)
    runSearch(next)
  }

  const toggleExpand = (repoId: string) => {
    if (expanded === repoId) {
      setExpanded(null)
      return
    }
    setExpanded(repoId)
    if (!details[repoId]) {
      setDetails((d) => ({ ...d, [repoId]: "loading" }))
      fetchRepoDetail(repoId)
        .then((detail) => setDetails((d) => ({ ...d, [repoId]: detail })))
        .catch(() => setDetails((d) => ({ ...d, [repoId]: "error" })))
    }
    if (!xrayScans[repoId]) {
      setXrayScans((s) => ({ ...s, [repoId]: "loading" }))
      fetchXrayScan(repoId)
        .then((scan) => setXrayScans((s) => ({ ...s, [repoId]: scan })))
        .catch(() => setXrayScans((s) => ({ ...s, [repoId]: "error" })))
    }
  }

  const runLocalScan = () => {
    setScanState("loading")
    scanLocalLibrary()
      .then((res) => {
        setLocalScan(res)
        setScanState("idle")
      })
      .catch(() => setScanState("error"))
  }

  useEffect(() => {
    return runSearch({ ...DEFAULT_SEARCH, ...HUB_LANES[0].search })
  }, [])

  useEffect(() => {
    runLocalScan()
  }, [])

  const unregisteredRads = useMemo(() => localScan?.rad.filter((r) => !r.registered) ?? [], [localScan])
  const checkpointCount = localScan?.checkpoints.length ?? 0

  return (
    <div className="flex flex-col gap-4 p-4 md:p-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold tracking-tight">Model Hub</h1>
          <p className="text-sm text-muted-foreground">
            Explore Hugging Face, check the fit against measured bandwidth, depth checks and VRAM headroom, install in one click, and auto-tune for this machine.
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

      {/* direct analysis entry — the same dialog answers it */}
      <form
        className="flex flex-wrap gap-2"
        onSubmit={(e) => {
          e.preventDefault()
          void analyzeTarget(manualTarget)
        }}
      >
        <Input
          value={manualTarget}
          onChange={(e) => setManualTarget(e.target.value)}
          placeholder="Analyze any model — org/repo or /path/to/model.rad …"
          className="h-8 min-w-64 flex-1 font-mono text-xs"
        />
        <Button size="sm" type="submit" disabled={!manualTarget.trim()}>
          <Sparkles className="size-3.5" />
          Analyze Fit
        </Button>
      </form>

      <Tabs value={tab} onValueChange={setTab}>
        <TabsList>
          <TabsTrigger value="explore" className="px-3">Explore</TabsTrigger>
          <TabsTrigger value="installs" className="px-3">
            Installs &amp; Fleet
            {jobActive && <Loader2 className="ml-1.5 size-3 animate-spin text-primary" />}
          </TabsTrigger>
          <TabsTrigger value="library" className="px-3">
            Local Library
            {(unregisteredRads.length > 0 || checkpointCount > 0) && (
              <span className="ml-1.5 rounded-full bg-primary/15 px-1.5 text-[10px] font-medium text-primary">
                {unregisteredRads.length + checkpointCount}
              </span>
            )}
          </TabsTrigger>
        </TabsList>

        {/* ============================== EXPLORE ============================== */}
        <TabsContent value="explore" className="flex flex-col gap-3 pt-2">
          <div className="flex flex-wrap items-center gap-1.5">
            {HUB_LANES.map((lane) => (
              <Button
                key={lane.id}
                size="xs"
                variant={activeLane === lane.id ? "default" : "outline"}
                title={lane.hint}
                onClick={() => applyLane(lane.id)}
              >
                {lane.id === "trending" && <Flame className="size-3" />}
                {lane.label}
              </Button>
            ))}
          </div>

          <form
            className="flex flex-wrap items-center gap-2"
            onSubmit={(e) => {
              e.preventDefault()
              submitSearch()
            }}
          >
            <Input
              value={search.query}
              onChange={(e) => setSearch((s) => ({ ...s, query: e.target.value }))}
              placeholder="Search all of Hugging Face — qwen, mistral, vision, embedding…"
              className="h-8 min-w-56 flex-1 text-xs"
            />
            <select
              value={search.sort}
              onChange={(e) => { const next = { ...search, sort: e.target.value as HfSearchParams["sort"] }; setSearch(next); setActiveLane(""); runSearch(next) }}
              className="h-8 rounded-md border bg-background px-2 text-xs focus:outline-none focus:ring-2 focus:ring-ring"
              title="Sort order — server-side at Hugging Face"
            >
              {SORTS.map((s) => <option key={s.id} value={s.id}>{s.label}</option>)}
            </select>
            <Button size="sm" type="submit" disabled={loading}>
              {loading ? <Loader2 className="size-3.5 animate-spin" /> : <Search className="size-3.5" />}
              Search
            </Button>
            <Button size="sm" variant="ghost" type="button" onClick={() => setShowAdvanced((v) => !v)}>
              {showAdvanced ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
              Filters
            </Button>
          </form>

          {showAdvanced && (
            <div className="flex flex-wrap items-center gap-2 rounded-md border bg-background/50 p-2.5">
              <Input
                value={search.author}
                onChange={(e) => setSearch((s) => ({ ...s, author: e.target.value }))}
                placeholder="Author / org — e.g. Qwen, unsloth, bartowski"
                className="h-8 w-56 text-xs"
              />
              <select
                value={search.pipelineTag}
                onChange={(e) => setSearch((s) => ({ ...s, pipelineTag: e.target.value }))}
                className="h-8 rounded-md border bg-background px-2 text-xs focus:outline-none focus:ring-2 focus:ring-ring"
                title="Task lane"
              >
                {PIPELINE_TAGS.map((t) => <option key={t.id} value={t.id}>{t.label}</option>)}
              </select>
              <select
                value={search.filter}
                onChange={(e) => setSearch((s) => ({ ...s, filter: e.target.value }))}
                className="h-8 rounded-md border bg-background px-2 text-xs focus:outline-none focus:ring-2 focus:ring-ring"
                title="Tag filter"
              >
                <option value="">Any format</option>
                <option value="gguf">GGUF</option>
                <option value="safetensors">safetensors</option>
                <option value="moe">MoE</option>
                <option value="endpoints_compatible">Endpoints-compatible</option>
              </select>
              {(search.author || search.pipelineTag || search.filter) && (
                <Button
                  size="xs"
                  variant="ghost"
                  type="button"
                  onClick={() => setSearch((s) => ({ ...s, author: "", pipelineTag: "", filter: "" }))}
                >
                  <X className="size-3" />
                  Clear
                </Button>
              )}
              <span className="text-[11px] text-muted-foreground">apply with Search — all filters are server-side at HF</span>
            </div>
          )}

          {hfError ? (
            <div className="rounded-lg border border-warn/40 bg-warn/10 p-3 text-xs text-muted-foreground">
              Could not reach Hugging Face via Empyrean server ({hfError}). The other tabs still work offline.
            </div>
          ) : loading && results.length === 0 ? (
            <div className="flex items-center gap-2 py-8 text-xs text-muted-foreground">
              <Loader2 className="size-4 animate-spin text-primary" />
              Searching Hugging Face…
            </div>
          ) : results.length === 0 ? (
            <div className="py-6 text-xs text-muted-foreground">No matching models found — loosen the filters or try a broader query.</div>
          ) : (
            <>
              <div className="grid gap-2 md:grid-cols-2 xl:grid-cols-3">
                {results.map((r) => {
                  const fit = estimateFit(r.id, vramTotal, hostBudget)
                  const installed = installedMatchFor(r.id, models.map((m) => m.file ?? ""))
                  const isOpen = expanded === r.id
                  const detail = details[r.id]
                  return (
                    <div key={r.id} className={cn("flex flex-col gap-2 rounded-lg border bg-background/50 p-3", isOpen && "md:col-span-2 xl:col-span-3")}>
                      <div className="flex items-start justify-between gap-2">
                        <button
                          type="button"
                          aria-expanded={isOpen}
                          onClick={() => toggleExpand(r.id)}
                          className="flex min-w-0 items-center gap-1 text-left font-medium text-sm hover:text-primary"
                          title="Expand for real sizes, fit math and the conversion path"
                        >
                          {isOpen ? <ChevronDown className="size-3.5 shrink-0" /> : <ChevronRight className="size-3.5 shrink-0" />}
                          <span className="truncate">{r.id}</span>
                        </button>
                        <span
                          className={cn("shrink-0 rounded-full border px-2 py-0.5 text-[10px] font-medium", fitTone(fit.verdict))}
                          title="Name-based estimate — expand for measured truth"
                        >
                          {fit.label}
                        </span>
                      </div>
                      <div className="num flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
                        <span>{fNum(r.downloads)} dl</span>
                        <span>· {fNum(r.likes)} likes</span>
                        {r.isRad && <span className="rounded bg-primary/15 px-1.5 py-0.5 text-[10px] font-medium text-primary">.rad</span>}
                        {!r.isRad && r.isGguf && <span className="rounded bg-muted px-1.5 py-0.5 text-[10px]">GGUF</span>}
                        {installed && (
                          <span className="rounded bg-ok/15 px-1.5 py-0.5 text-[10px] font-medium text-ok" title="A model with this name already serves in your fleet (name-matched, heuristic)">
                            in fleet
                          </span>
                        )}
                      </div>

                      {isOpen && (
                        <>
                          {(xrayScans[r.id] === "loading" || xrayScans[r.id] == null) && xrayScans[r.id] !== "error" && (
                            <div className="flex items-center gap-2 rounded-md border bg-card/60 px-2.5 py-2 text-[11px] text-muted-foreground">
                              <Loader2 className="size-3 animate-spin text-primary" />
                              Checkpoint health scan streaming (~100 MB forensic sample, typically 10–20 s)…
                            </div>
                          )}
                          {xrayScans[r.id] != null && xrayScans[r.id] !== "loading" && xrayScans[r.id] !== "error" && (
                            <XrayHealthBanner scan={xrayScans[r.id] as XrayScanResult} />
                          )}
                        </>
                      )}
                      {isOpen && (
                        detail === "loading" || detail == null ? (
                          <div className="flex items-center gap-2 rounded-md border bg-card/60 p-3 text-xs text-muted-foreground">
                            <Loader2 className="size-3.5 animate-spin text-primary" />
                            Fetching real file sizes, config and card…
                          </div>
                        ) : detail === "error" ? (
                          <div className="rounded-md border border-warn/40 bg-warn/10 p-2.5 text-xs text-muted-foreground">
                            Repo detail fetch failed — Hugging Face may be rate-limiting. Try again in a moment.
                          </div>
                        ) : (
                          <RepoDetailPanel
                            detail={detail}
                            vramTotal={vramTotal}
                            hostBudget={hostBudget}
                            onAnalyze={() => void analyzeTarget(r.id)}
                          />
                        )
                      )}

                      {!isOpen && (
                        <div className="mt-auto flex flex-wrap gap-1.5 pt-1">
                          <Button size="xs" variant="default" onClick={() => void analyzeTarget(r.id)}>
                            <Sparkles className="size-3" />
                            Analyze &amp; Add
                          </Button>
                          <Button size="xs" variant="outline" onClick={() => toggleExpand(r.id)}>
                            <Eye className="size-3" />
                            Details
                          </Button>
                          <CopyInline text={pullCommandFor(r.id)} label="Copy CLI" />
                        </div>
                      )}
                    </div>
                  )
                })}
              </div>
              <div className="flex items-center justify-center gap-3 pt-1">
                {search.limit < 96 && (
                  <Button size="xs" variant="outline" disabled={loading} onClick={loadMore}>
                    {loading ? <Loader2 className="size-3 animate-spin" /> : <ChevronDown className="size-3" />}
                    Load more ({results.length} shown)
                  </Button>
                )}
                <span className="text-[11px] text-muted-foreground">
                  {loading ? "searching…" : `${results.length} results`}
                </span>
              </div>
            </>
          )}
        </TabsContent>

        {/* ============================== INSTALLS & FLEET ============================== */}
        <TabsContent value="installs" className="flex flex-col gap-4 pt-2">
          {jobError && (
            <div className="rounded-lg border border-bad/40 bg-bad/10 px-3 py-2 text-xs text-bad">{jobError}</div>
          )}

          {job ? (
            <JobConsole job={job} jobActive={jobActive} stale={jobStale} onCancel={cancelJob} />
          ) : (
            <div className="rounded-lg border border-dashed p-4 text-xs text-muted-foreground">
              No install or auto-tune jobs yet. Analyze any model — from Explore, the Local Library, or the input above —
              and the job runs here with a live console.
            </div>
          )}

          <Panel
            title="Installed Fleet"
            description="Dynamic unpinned swapping. Auto-tune measures memory bandwidth, benchmarks working-context depth, tests host-KV on stream-capable models, and gates VRAM headroom while it hill-climbs the fastest settings for this machine."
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
                          <AutoTuneButton
                            model={m}
                            disabled={jobActive}
                            navigateOnStart={false}
                            onStarted={() => { void refreshJob() }}
                          />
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
        </TabsContent>

        {/* ============================== LOCAL LIBRARY ============================== */}
        <TabsContent value="library" className="flex flex-col gap-3 pt-2">
          <div className="flex items-center justify-between gap-2">
            <p className="text-xs text-muted-foreground">
              Unregistered .rad containers and convertible checkpoints on your drives — registration reuses the exact rad-prep pipeline.
            </p>
            <Button size="xs" variant="outline" disabled={scanState === "loading"} onClick={runLocalScan}>
              {scanState === "loading" ? <Loader2 className="size-3 animate-spin" /> : <RefreshCw className="size-3" />}
              Rescan
            </Button>
          </div>

          {scanState === "error" ? (
            <div className="rounded-lg border border-warn/40 bg-warn/10 p-3 text-xs text-muted-foreground">
              Local scan failed — the fleet API may be restarting.
            </div>
          ) : !localScan ? (
            <div className="flex items-center gap-2 py-4 text-xs text-muted-foreground">
              <Loader2 className="size-4 animate-spin text-primary" />
              Scanning model drives…
            </div>
          ) : (
            <div className="flex flex-col gap-3 text-xs">
              {unregisteredRads.length === 0 && checkpointCount === 0 ? (
                <div className="rounded-lg border border-dashed p-4 text-muted-foreground">
                  Nothing unregistered — every .rad on the scanned roots is already in the fleet.
                  <span className="num ml-1 text-[11px]">({localScan.registered_count} registered · scanned in {localScan.scanned_ms} ms)</span>
                </div>
              ) : (
                <>
                  {unregisteredRads.length > 0 && (
                    <div className="flex flex-col gap-1.5">
                      <div className="font-medium text-foreground">
                        Unregistered .rad containers ({unregisteredRads.length})
                      </div>
                      {unregisteredRads.slice(0, 10).map((r) => (
                        <div key={r.realpath} className="flex flex-wrap items-center gap-2 rounded-md border bg-background/50 px-2.5 py-1.5">
                          <HardDrive className="size-3.5 shrink-0 text-primary" />
                          <span className="min-w-0 flex-1 truncate font-mono text-[11px]" title={r.path}>{r.path}</span>
                          <span className="num shrink-0 text-muted-foreground">{fBytes(r.size_bytes)}</span>
                          <Button
                            size="xs"
                            variant="default"
                            disabled={jobActive}
                            title="Validate with the pre-flight advisor, then register into fleet.yaml through the proven rad-prep path"
                            onClick={() => void analyzeTarget(r.realpath)}
                          >
                            <Sparkles className="size-3" />
                            Analyze &amp; Register
                          </Button>
                        </div>
                      ))}
                    </div>
                  )}
                  {localScan.checkpoints.length > 0 && (
                    <div className="flex flex-col gap-1.5">
                      <div className="font-medium text-foreground">
                        Convertible checkpoints ({localScan.checkpoints.length})
                      </div>
                      {localScan.checkpoints.slice(0, 10).map((c) => (
                        <div key={c.path} className="flex flex-wrap items-center gap-2 rounded-md border bg-background/50 px-2.5 py-1.5">
                          <FolderSearch className="size-3.5 shrink-0 text-muted-foreground" />
                          <span className="min-w-0 flex-1 truncate font-mono text-[11px]" title={c.path}>{c.path}</span>
                          <span className="rounded bg-muted px-1.5 py-0.5 text-[10px]">{c.kind}</span>
                          <span className="num shrink-0 text-muted-foreground">{fBytes(c.size_bytes)}</span>
                          <Button
                            size="xs"
                            variant="outline"
                            disabled={jobActive}
                            title="Run the pre-flight advisor on this checkpoint — fit verdict, recipe match, then convert & register"
                            onClick={() => void analyzeTarget(c.path)}
                          >
                            <Sparkles className="size-3" />
                            Analyze &amp; Convert
                          </Button>
                        </div>
                      ))}
                    </div>
                  )}
                  {localScan.truncated && (
                    <div className="text-[11px] text-warn">scan hit its time budget — results are partial.</div>
                  )}
                </>
              )}
            </div>
          )}
        </TabsContent>
      </Tabs>

      {/* ============================== THE ANALYZE DIALOG ==============================
          every Analyze click — explorer rows, drill-downs, library rows, the manual
          input — lands here instantly. no more feedback vacuum at the wrong end of
          a long page. */}
      <Dialog open={dialogOpen} onOpenChange={setDialogOpen}>
        <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-base">
              {planning ? <Loader2 className="size-4 animate-spin text-primary" /> : <Sparkles className="size-4 text-primary" />}
              Pre-Flight Analysis
            </DialogTitle>
            <DialogDescription className="break-all font-mono text-xs">{dialogTarget}</DialogDescription>
          </DialogHeader>

          {planning ? (
            <div className="flex flex-col items-center gap-3 py-8">
              <Loader2 className="size-6 animate-spin text-primary" />
              <div className="text-center text-xs text-muted-foreground">
                Running the pre-flight physics check — fit verdict, security shield, recipe match, tuning outlook.
                <br />
                First-time repos can take half a minute: the advisor inspects every file before answering.
              </div>
            </div>
          ) : planError ? (
            <div className="rounded-lg border border-bad/40 bg-bad/10 px-3 py-2 text-xs text-bad">
              Pre-flight check failed: {planError}
            </div>
          ) : plan ? (
            <>
              <PlanResult
                plan={plan}
                jobActive={jobActive}
                onInstall={(tune) => void launchJob({ mode: "add", target: plan.target, tune })}
              />
              {jobError && (
                <div className="mt-2 rounded-lg border border-bad/40 bg-bad/10 px-3 py-2 text-xs text-bad">{jobError}</div>
              )}
              {job && job.target === plan.target && (
                <div className="mt-3 flex flex-col gap-2 border-t pt-3">
                  <div className="text-xs font-medium text-muted-foreground">Install progress</div>
                  <JobConsole job={job} jobActive={jobActive} stale={jobStale} onCancel={cancelJob} />
                </div>
              )}
            </>
          ) : null}

          {job && !planning && !plan && !planError && (
            <JobConsole job={job} jobActive={jobActive} stale={jobStale} onCancel={cancelJob} />
          )}
        </DialogContent>
      </Dialog>
    </div>
  )
}
