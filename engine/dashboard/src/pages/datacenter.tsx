// Data Center — the user's private inference history, shaped into useful facts:
// what ran, how much it produced, where speed and cache reuse went, and what stayed local.
import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react"
import { Activity, AlertTriangle, Brain, Check, CheckCircle2, Clock, Copy, Database, Download, Gauge, HardDrive, Layers, MessageSquare, RefreshCw, Settings2, ShieldCheck, Sparkles } from "lucide-react"
import { AutoTuneButton } from "@/components/tune-action"
import { Empty, Kpi, Panel, PartBar, type Part } from "@/components/bits"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { withModel, type FleetModel, type HistoryBody, type Stats } from "@/lib/api"
import { loadThreads, type ChatThread } from "@/lib/chat"
import { advisorHints, cacheReusePct, compactTokens, eventLine, historyDays, meaningfulEvents, neuronChannelsCsv, weightedDecodeTps } from "@/lib/datacenter"
import { buildDataset, buildFineTuneRow, datasetJsonl, estimateDatasetTokens, usableThreads } from "@/lib/dataset"
import { useFetched } from "@/lib/fetched"
import { buildProfile, drafterLabel, loadProfiles, saveProfile, type ModelInfo, type ModelGraph, type ModelProfile } from "@/lib/profile"
import { fBytes, fDur, fNum, fSig } from "@/lib/format"
import { displayNameOf, hasOwnName } from "@/lib/names"
import { formatTelemetryDigest, type TelemetrySummary } from "@/lib/settings"
import { fleet as fleetScope, useScope } from "@/lib/store"
import { chatHref, hrefOf, settingsHref } from "@/lib/ui"

type SortKey = "requests" | "output" | "speed" | "cache"
const SORTS: Array<{ id: SortKey; label: string }> = [
  { id: "requests", label: "Most used" },
  { id: "output", label: "Most tokens" },
  { id: "speed", label: "Fastest measured" },
  { id: "cache", label: "Best cache reuse" },
]
const TONE: Record<string, string> = { ok: "var(--ok)", warn: "var(--warn)", bad: "var(--bad)", muted: "var(--idle)" }
const VIRTUAL_POOLS = new Set(["active", "flagship", "fast"])

function timeLabel(iso?: string): string {
  if (!iso) return ""
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? "" : d.toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })
}

export function DataCenterPage() {
  const { data, error, stale } = useFetched<TelemetrySummary>("admin/telemetry", 15000)
  const scope = useScope(fleetScope)
  const [filter, setFilter] = useState("")
  const [sort, setSort] = useState<SortKey>("requests")
  const [copied, setCopied] = useState(false)
  const [profiles, setProfiles] = useState<Record<string, ModelProfile>>(() => loadProfiles())
  const refreshProfiles = useCallback(() => setProfiles(loadProfiles()), [])

  const fleetModels = useMemo(() => (scope.live?.models ?? []).filter((m) => m.adapter !== true), [scope.live?.models])
  const names = useMemo(() => new Map(fleetModels.map((m) => [m.id, displayNameOf(m)])), [fleetModels])
  const ownNames = useMemo(() => new Set(fleetModels.filter((m) => hasOwnName(m)).map((m) => m.id)), [fleetModels])

  const rows = useMemo(() => {
    if (!data) return []
    const q = filter.trim().toLowerCase()
    const matched = data.models.filter((m) => {
      if (VIRTUAL_POOLS.has(m.id)) return false
      if (!(m.requests > 0 || m.loads > 0 || m.failures > 0)) return false
      if (!q) return true
      const name = names.get(m.id) ?? m.id
      return m.id.toLowerCase().includes(q) || name.toLowerCase().includes(q)
    })
    return matched.slice().sort((a, b) => {
      if (sort === "output") return b.output_tokens - a.output_tokens || b.requests - a.requests
      if (sort === "speed") return b.avg_decode_tps - a.avg_decode_tps || b.requests - a.requests
      if (sort === "cache") return b.avg_cache_hit_pct - a.avg_cache_hit_pct || b.requests - a.requests
      return b.requests - a.requests || b.output_tokens - a.output_tokens
    })
  }, [data, filter, sort, names])

  if (!data) {
    return <div className="p-4 md:p-6"><Empty>{error ?? "Loading your local data center…"}</Empty></div>
  }

  const w = data.window
  const reuse = cacheReusePct(w)
  const days = historyDays(w)
  const avgTps = weightedDecodeTps(data.models)
  const outputTotal = data.models.reduce((a, m) => a + m.output_tokens, 0) || 1
  const byOutput = data.models.slice().sort((a, b) => b.output_tokens - a.output_tokens)
  const topOutput = byOutput.slice(0, 5)
  const otherOutput = byOutput.slice(5).reduce((a, m) => a + m.output_tokens, 0)
  const topModel = data.models[0]
  const fastest = data.models.filter((m) => m.avg_decode_tps > 0).slice().sort((a, b) => b.avg_decode_tps - a.avg_decode_tps)[0]
  const longest = data.models.filter((m) => m.max_ctx_tokens > 0).slice().sort((a, b) => b.max_ctx_tokens - a.max_ctx_tokens)[0]
  const events = meaningfulEvents(data.recent_events, 8)
  const liveModels = data.models.filter((m) => !VIRTUAL_POOLS.has(m.id))
  const historyCount = liveModels.filter((m) => m.requests > 0 || m.loads > 0 || m.failures > 0).length
  const hints = advisorHints(liveModels, profiles)
  const fleetById = new Map(fleetModels.map((m) => [m.id, m]))
  const nameFor = (id: string) => names.get(id) ?? id

  const copyDigest = () => {
    void navigator.clipboard?.writeText(formatTelemetryDigest(data)).then(() => {
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1500)
    })
  }

  return (
    <div className="flex flex-col gap-4 p-4 md:p-6">
      <div className="flex flex-col gap-3 lg:flex-row lg:items-start lg:justify-between">
        <div className="flex items-start gap-3">
          <span className="grid size-10 shrink-0 place-items-center rounded-xl bg-primary/10 text-primary"><Database className="size-5" /></span>
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="text-xl font-semibold tracking-tight">Data Center</h1>
              <span className="inline-flex items-center gap-1 rounded-full border border-ok/35 bg-ok/10 px-2 py-0.5 text-[10px] font-medium tracking-wider text-ok uppercase">
                <ShieldCheck className="size-3" /> Local only · no prompts or keys
              </span>
            </div>
            <p className="mt-1 max-w-2xl text-sm text-muted-foreground">
              Your private inference history: what your models did, how fast they ran, and how much work stayed on this machine.
            </p>
          </div>
        </div>
        <div className="flex flex-wrap gap-2 lg:shrink-0">
          <Button size="sm" variant="outline" render={<a href="/admin/telemetry/export" download />}><Download className="size-3.5" />Export data</Button>
          <Button size="sm" variant="outline" onClick={copyDigest}>{copied ? <Check className="size-3.5 text-ok" /> : <Copy className="size-3.5" />}{copied ? "Copied report" : "Copy report"}</Button>
        </div>
      </div>

      {error && (
        <div className="rounded-lg border border-warn/40 bg-warn/10 px-3 py-2 text-xs text-muted-foreground">
          {stale ? `Showing the last snapshot — refresh failed: ${error}` : error}
        </div>
      )}

      {!data.config.enabled && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-warn/40 bg-warn/10 px-4 py-3 text-xs">
          <span className="flex items-start gap-2">
            <AlertTriangle className="mt-0.5 size-3.5 shrink-0 text-warn" />
            <span><span className="font-medium text-foreground">Local history is paused.</span> New runs are not recorded while collection is off. Your earlier history is still shown below.</span>
          </span>
          <Button size="xs" variant="outline" render={<a href={settingsHref} />}><Settings2 className="size-3" />Collection settings</Button>
        </div>
      )}

      {w.requests === 0 && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-primary/20 bg-card px-4 py-3 text-xs">
          <span className="text-muted-foreground">No recorded requests yet. Chat with a model and this page fills in automatically.</span>
          <Button size="xs" render={<a href={chatHref()} />}><MessageSquare className="size-3" />Open Chat</Button>
        </div>
      )}

      <div className="grid grid-cols-2 gap-3 md:grid-cols-3 2xl:grid-cols-6">
        <Kpi icon={<Activity />} label="Requests served" value={fNum(w.requests)} detail={`${fNum(w.sessions)} sessions${days > 0 ? ` over ${days.toFixed(1)} days` : ""}`} />
        <Kpi icon={<Sparkles />} label="Tokens generated" value={compactTokens(w.total_output_tokens)} detail={w.requests > 0 ? `${fNum(w.total_output_tokens / w.requests)} per request on average` : "no requests yet"} />
        <Kpi icon={<Layers />} label="Prompt processed" value={compactTokens(w.total_prompt_tokens)} detail={`${compactTokens(w.total_cached_tokens)} reused from cache (${reuse.toFixed(1)}%)`} />
        <Kpi icon={<Gauge />} label="Average speed" value={avgTps != null ? fSig(avgTps) : "–"} unit={avgTps != null ? "tok/s" : undefined} detail="decode speed, weighted by requests" />
        <Kpi icon={<HardDrive />} label="Local data" value={fBytes(data.config.bytes)} detail={`${fNum(data.config.events)} events · ${data.config.rotated_files} rotated files`} />
        <Kpi icon={<Clock />} label="History span" value={days > 0 ? days.toFixed(1) : "–"} unit={days > 0 ? "days" : undefined} detail={data.config.enabled ? `recording every ${data.config.sample_interval_s}s heartbeat` : "recording paused"} />
      </div>

      <div className="grid gap-4 xl:grid-cols-[1.15fr_1fr]">
        <Panel title="Work by model" description="Where your generated tokens came from — top models first">
          {byOutput.length === 0 ? (
            <Empty>No model usage recorded yet</Empty>
          ) : (
            <div className="flex flex-col gap-3.5">
              {topOutput.map((m, i) => {
                const pct = (100 * m.output_tokens) / outputTotal
                return (
                  <div key={m.id} className="flex flex-col gap-1.5">
                    <div className="flex items-center justify-between gap-3 text-xs">
                      <span className="flex min-w-0 items-center gap-2">
                        <i className="size-2 shrink-0 rounded-full" style={{ background: i < 8 ? `var(--series-${i + 1})` : "var(--idle)" }} />
                        <span className="truncate font-medium">{nameFor(m.id)}</span>
                        {ownNames.has(m.id) && <span className="num hidden truncate text-[10px] text-muted-foreground sm:inline">{m.id}</span>}
                      </span>
                      <span className="num shrink-0 text-muted-foreground">{compactTokens(m.output_tokens)} · {pct.toFixed(1)}%</span>
                    </div>
                    <div className="h-2 overflow-hidden rounded-full bg-muted">
                      <div className="h-full rounded-full" style={{ width: Math.max(1, pct) + "%", background: i < 8 ? `var(--series-${i + 1})` : "var(--idle)" }} />
                    </div>
                    <div className="num text-[11px] text-muted-foreground">{fNum(m.requests)} requests · {fSig(m.avg_decode_tps)} tok/s average</div>
                  </div>
                )
              })}
              {otherOutput > 0 && (
                <div className="border-t border-border/60 pt-2.5 text-[11px] text-muted-foreground">
                  Other models: <span className="num">{compactTokens(otherOutput)}</span> tokens ({((100 * otherOutput) / outputTotal).toFixed(1)}%)
                </div>
              )}
            </div>
          )}
        </Panel>

        <Panel title="Highlights" description="The fastest way to understand your fleet">
          <div className="flex flex-col gap-2">
            {topModel && (
              <InsightRow icon={<MessageSquare />} label="Most used" value={nameFor(topModel.id)}
                detail={`${fNum(topModel.requests)} requests · ${compactTokens(topModel.output_tokens)} tokens generated`} />
            )}
            {fastest && (
              <InsightRow icon={<Gauge />} label="Fastest measured" value={nameFor(fastest.id)}
                detail={`${fSig(fastest.avg_decode_tps)} tok/s average · ${fSig(fastest.p95_decode_tps)} tok/s at p95`} />
            )}
            {longest && (
              <InsightRow icon={<Layers />} label="Longest context" value={nameFor(longest.id)}
                detail={`Up to ${fNum(longest.max_ctx_tokens)} tokens in one request`} />
            )}
            <InsightRow icon={<RefreshCw />} label="Cache reuse" value={`${reuse.toFixed(1)}%`}
              detail={`${compactTokens(w.total_cached_tokens)} prompt tokens reused instead of read again`} />
            {w.failures > 0 && (
              <InsightRow icon={<AlertTriangle />} label="Failed starts" value={`${fNum(w.failures)} across ${fNum(w.loads)} successful loads`}
                detail="Check recent failures below and try auto-tune for a better fit" tone="warn" />
            )}
          </div>
        </Panel>
      </div>

      <Panel
        title="Optimization advisor"
        description="Next steps from your measured runs. Auto-tune always asks before it pauses loaded models."
      >
        {hints.length === 0 ? (
          <Empty>No tuning suggestions yet. Run more requests and this advisor will look for failed starts, low cache reuse, slow first tokens, and weak draft acceptance.</Empty>
        ) : (
          <div className="grid gap-2.5 md:grid-cols-2">
            {hints.map((h) => {
              const fm = fleetById.get(h.modelId)
              return (
                <div key={h.modelId} className="flex flex-col justify-between gap-3 rounded-xl border border-border/70 bg-background/40 p-3">
                  <div className="flex items-start gap-2.5">
                    <span className={`mt-0.5 grid size-7 shrink-0 place-items-center rounded-lg [&_svg]:size-3.5 ${h.tone === "warn" ? "bg-warn/10 text-warn" : "bg-primary/10 text-primary"}`}>
                      {h.action === "tune" ? <Sparkles /> : h.action === "reuse" ? <RefreshCw /> : h.action === "settings" ? <Settings2 /> : <Clock />}
                    </span>
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-baseline gap-x-2">
                        <span className="truncate text-sm font-medium">{nameFor(h.modelId)}</span>
                        <span className="text-xs text-muted-foreground">{h.title}</span>
                      </div>
                      <p className="mt-1 text-xs leading-relaxed text-muted-foreground">{h.detail}</p>
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5 pl-9">
                    {h.action === "tune" && fm && <AutoTuneButton model={fm} />}
                    {h.action === "settings" && <Button size="xs" variant="outline" render={<a href={settingsHref} />}><Settings2 className="size-3" />Open settings</Button>}
                    {fm && <Button size="xs" variant="ghost" render={<a href={hrefOf(fm.id)} />}>Open model</Button>}
                  </div>
                </div>
              )
            })}
          </div>
        )}
      </Panel>

      <Panel
        title="Model performance"
        description={`${fNum(historyCount)} models in your local history`}
        flush
        action={
          <div className="flex flex-wrap items-center gap-1.5">
            <Input value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="Filter models…" className="h-8 w-40 text-xs" aria-label="Filter models" />
            <select
              value={sort}
              onChange={(e) => setSort(e.target.value as SortKey)}
              aria-label="Sort models"
              className="h-8 rounded-md border bg-background px-2 text-xs focus:outline-none focus:ring-2 focus:ring-ring"
            >
              {SORTS.map((s) => <option key={s.id} value={s.id}>{s.label}</option>)}
            </select>
          </div>
        }
      >
        {rows.length === 0 ? (
          <div className="px-4 pb-2 text-sm text-muted-foreground">{data.models.length === 0 ? "No model history yet." : "No model matches this filter."}</div>
        ) : (
          <div className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow className="hover:bg-transparent">
                  <TableHead className="pl-4">Model</TableHead>
                  <TableHead className="text-right">Requests</TableHead>
                  <TableHead className="text-right">Output</TableHead>
                  <TableHead className="text-right">Avg / P95 speed</TableHead>
                  <TableHead className="text-right">Avg first token</TableHead>
                  <TableHead className="text-right">Cache reuse</TableHead>
                  <TableHead className="text-right">Peak context</TableHead>
                  <TableHead className="pr-4 text-right">Loads / failed</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {rows.map((m) => (
                  <TableRow key={m.id}>
                    <TableCell className="max-w-64 pl-4">
                      <div className="truncate font-medium" title={nameFor(m.id)}>{nameFor(m.id)}</div>
                      {ownNames.has(m.id) && <div className="num truncate text-xs text-muted-foreground" title={m.id}>{m.id}</div>}
                    </TableCell>
                    <TableCell className="num text-right">{fNum(m.requests)}</TableCell>
                    <TableCell className="num text-right">{compactTokens(m.output_tokens)}</TableCell>
                    <TableCell className="num text-right">{fSig(m.avg_decode_tps)} <span className="text-muted-foreground">/ {fSig(m.p95_decode_tps)} tok/s</span></TableCell>
                    <TableCell className="num text-right">{m.avg_ttft_s > 0 ? fDur(m.avg_ttft_s) : "–"}</TableCell>
                    <TableCell className="num text-right">{m.avg_cache_hit_pct > 0 ? `${m.avg_cache_hit_pct.toFixed(1)}%` : "–"}</TableCell>
                    <TableCell className="num text-right">{m.max_ctx_tokens > 0 ? compactTokens(m.max_ctx_tokens) : "–"}</TableCell>
                    <TableCell className="num pr-4 text-right">{fNum(m.loads)} <span className={m.failures > 0 ? "text-bad" : "text-muted-foreground"}>/ {fNum(m.failures)}</span></TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        )}
      </Panel>

      <ModelProfilePanel fleetModels={fleetModels} names={names} profiles={profiles} onProfilesChanged={refreshProfiles} />
      <ModelSignals fleetModels={fleetModels} names={names} />
      <TrainingDataset names={names} />

      <div className="grid gap-4 xl:grid-cols-2">
        <Panel title="Recent activity" description="What changed recently, without the heartbeat noise">
          {events.length === 0 && data.recent_errors.length === 0 ? (
            <Empty>No recent activity yet. Model loads, requests, and notes will appear here.</Empty>
          ) : (
            <div className="flex flex-col gap-3">
              {events.length > 0 && (
                <div className="flex flex-col divide-y divide-border/50">
                  {events.map((ev, i) => {
                    const line = eventLine(ev)
                    return (
                      <div key={(ev.ts ?? 0) + ":" + i} className="flex items-start gap-3 py-2 first:pt-0 last:pb-0">
                        <span className="mt-1.5 size-2 shrink-0 rounded-full" style={{ background: TONE[line.tone] }} />
                        <div className="min-w-0 flex-1">
                          <div className="truncate text-sm font-medium">{line.title}</div>
                          {line.detail && <div className="mt-0.5 truncate text-xs text-muted-foreground">{line.detail}</div>}
                        </div>
                        <span className="num shrink-0 text-[11px] text-muted-foreground">{timeLabel(ev.iso)}</span>
                      </div>
                    )
                  })}
                </div>
              )}
              {data.recent_errors.length > 0 && (
                <div className="rounded-lg border border-warn/35 bg-warn/5 p-3">
                  <div className="flex items-center gap-1.5 text-xs font-semibold tracking-wide text-warn uppercase">
                    <AlertTriangle className="size-3.5" />Recent failed starts
                  </div>
                  <div className="mt-2 flex flex-col gap-1.5">
                    {data.recent_errors.slice(0, 3).map((e, i) => (
                      <div key={(e.ts ?? 0) + ":" + i} className="flex items-baseline gap-2 text-xs">
                        <span className="num shrink-0 font-mono text-[11px] text-muted-foreground">{timeLabel(e.iso)}</span>
                        <span className="shrink-0 font-medium">{nameFor(e.model ?? "")}</span>
                        <span className="min-w-0 flex-1 truncate text-muted-foreground" title={e.error}>{e.error ?? "No reason was given"}</span>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}
        </Panel>

        <Panel
          title="Your data stays here"
          description="Privacy, footprint, and controls for your local history"
          action={<Button size="sm" variant="outline" render={<a href={settingsHref} />}><Settings2 className="size-3.5" />Collection settings</Button>}
        >
          <div className="flex flex-col gap-3">
            <div className="flex items-start gap-2.5 rounded-lg border border-ok/30 bg-ok/5 px-3 py-2.5 text-xs">
              <ShieldCheck className="mt-0.5 size-4 shrink-0 text-ok" />
              <span className="text-muted-foreground">
                <span className="font-medium text-foreground">Local only.</span> Your history records counts, timings, model names, and notes. It does not record prompts, keys, IP addresses, or file paths.
              </span>
            </div>
            <dl className="grid grid-cols-2 gap-3 text-xs sm:grid-cols-4">
              <div><dt className="text-muted-foreground">Data file</dt><dd className="num mt-0.5 text-sm font-medium">{fBytes(data.config.bytes)}</dd></div>
              <div><dt className="text-muted-foreground">Events</dt><dd className="num mt-0.5 text-sm font-medium">{fNum(data.config.events)}</dd></div>
              <div><dt className="text-muted-foreground">History</dt><dd className="num mt-0.5 text-sm font-medium">{days > 0 ? `${days.toFixed(1)} days` : "–"}</dd></div>
              <div><dt className="text-muted-foreground">Collection</dt><dd className={`mt-0.5 text-sm font-medium ${data.config.enabled ? "text-ok" : "text-warn"}`}>{data.config.enabled ? "On" : "Paused"}</dd></div>
            </dl>
            <div className="truncate rounded-md bg-muted/45 px-2.5 py-1.5 font-mono text-[11px] text-muted-foreground" title={data.config.path}>
              {data.config.path}
            </div>
            <div className="flex flex-wrap gap-2">
              <Button size="sm" variant="outline" render={<a href="/admin/telemetry/export" download />}><Download className="size-3.5" />Full history (JSONL)</Button>
              <Button size="sm" variant="outline" render={<a href="/admin/telemetry/export?format=summary" download />}><Download className="size-3.5" />Summary report (JSON)</Button>
              <Button size="sm" variant="ghost" onClick={copyDigest}>{copied ? <Check className="size-3.5 text-ok" /> : <Copy className="size-3.5" />}{copied ? "Copied" : "Copy text report"}</Button>
            </div>
            {data.recent_feedback.length > 0 && (
              <div className="border-t border-border/60 pt-3">
                <div className="flex items-center gap-1.5 text-xs font-semibold tracking-wide text-muted-foreground uppercase"><CheckCircle2 className="size-3.5" />Your recent notes</div>
                <div className="mt-2 flex flex-col gap-1.5">
                  {data.recent_feedback.slice(0, 3).map((f, i) => (
                    <div key={(f.iso ?? "") + i} className="flex items-baseline gap-2 text-xs">
                      <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 font-mono text-[10px]">{f.tag ?? f.rating ?? "note"}</span>
                      <span className="min-w-0 flex-1 truncate">{f.note}</span>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        </Panel>
      </div>
    </div>
  )
}

function InsightRow({ icon, label, value, detail, tone = "primary" }: { icon: ReactNode; label: string; value: string; detail: string; tone?: "primary" | "warn" }) {
  return (
    <div className="flex items-start gap-3 rounded-lg border border-border/60 bg-background/40 px-3 py-2.5">
      <span className={`grid size-7 shrink-0 place-items-center rounded-lg [&_svg]:size-3.5 ${tone === "warn" ? "bg-warn/10 text-warn" : "bg-primary/10 text-primary"}`}>{icon}</span>
      <div className="min-w-0">
        <div className="text-[10px] font-semibold tracking-[0.1em] text-muted-foreground uppercase">{label}</div>
        <div className="mt-0.5 truncate text-sm font-medium" title={value}>{value}</div>
        <div className="mt-0.5 text-xs text-muted-foreground break-words">{detail}</div>
      </div>
    </div>
  )
}

function downloadText(name: string, text: string, type: string) {
  const url = URL.createObjectURL(new Blob([text], { type }))
  const a = document.createElement("a")
  a.href = url
  a.download = name
  document.body.appendChild(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

function ModelProfilePanel({ fleetModels, names, profiles, onProfilesChanged }: {
  fleetModels: FleetModel[]; names: Map<string, string>
  profiles: Record<string, ModelProfile>; onProfilesChanged: () => void
}) {
  const [picked, setPicked] = useState("")
  const isLoaded = (m: FleetModel) => m.state === "resident" || m.state === "loading"
  const candidates = fleetModels
    .filter((m) => !VIRTUAL_POOLS.has(m.id) && (isLoaded(m) || !!profiles[m.id]))
    .sort((a, b) => Number(isLoaded(b)) - Number(isLoaded(a)) || a.id.localeCompare(b.id))
  const selected = candidates.some((m) => m.id === picked) ? picked : (candidates[0]?.id ?? "")
  const model = candidates.find((m) => m.id === selected)
  const loaded = !!model && isLoaded(model)
  const { data: graph, error: graphError } = useFetched<ModelGraph>(loaded && selected ? withModel("graph", selected) : null)
  const { data: info } = useFetched<ModelInfo>(loaded && selected ? withModel("server_info", selected) : null)
  const { data: hist } = useFetched<HistoryBody<Stats>>(loaded && selected ? withModel("history", selected) : null, 10000)
  const liveKv = hist?.live?.kv_bytes_total ?? null
  const liveProfile = graph ? buildProfile(graph, info ?? undefined, { kvBytes: liveKv }) : null
  useEffect(() => {
    if (!selected || !liveProfile) return
    if (saveProfile(selected, liveProfile)) onProfilesChanged()
  }, [selected, liveProfile, onProfilesChanged])
  const profile = liveProfile ?? (selected ? profiles[selected] ?? null : null)
  const label = (id: string) => names.get(id) ?? id

  const facts: [string, string][] = profile ? [
    ["Architecture", profile.arch || "–"], ["Quantization", profile.quant || "none"],
    ["Layers", fNum(profile.layers)], ["Width", fNum(profile.width)],
    ["Vocabulary", fNum(profile.vocab)], ["Max context", fNum(profile.maxContext)],
    ["Sequences", fNum(profile.maxSeqs)], ["Drafter", drafterLabel(profile)],
    ["Ops", fNum(profile.ops)], ["Weights", fNum(profile.weights)],
    ["Weight size", fBytes(profile.weightBytes)], ["KV cache", fBytes(profile.kvBytes)],
  ] : []
  const mem: Part[] = profile ? ([
    ["Weights on card", profile.weightTiers?.onCard || profile.weightBytes || 0, 1],
    ["Activations", profile.arenaBytes || 0, 3],
    ["Host arena", profile.hostArenaBytes || 0, 5],
    ["Scratch", profile.scratchBytes || 0, 6],
    ["KV cache", profile.kvBytes || 0, 4],
  ] as [string, number, number][]).filter(([, v]) => v > 0)
    .map(([k, v, i]) => ({ key: k, label: k, value: v, color: `var(--series-${i})`, text: fBytes(v) })) : []
  const memMax = Math.max(...mem.map((p) => p.value), 1)
  const families = profile?.families.slice(0, 6) ?? []
  const famMax = Math.max(...families.map((f) => f.launches), 1)

  return (
    <Panel
      title={<>{""}<Layers className="mr-1.5 inline size-4 text-primary" />Model profile</>}
      description="Architecture, memory split, and kernel mix from the model's Details tab. Captured when a model loads and kept in this browser."
      action={candidates.length > 0 ? (
        <select
          value={selected}
          onChange={(e) => setPicked(e.target.value)}
          aria-label="Model for saved profile"
          className="h-8 max-w-[240px] rounded-md border border-border bg-background px-2 text-xs text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          {candidates.map((m) => <option key={m.id} value={m.id}>{isLoaded(m) ? "● " : ""}{label(m.id)}</option>)}
        </select>
      ) : undefined}
    >
      {candidates.length === 0 ? (
        <Empty>No model profile yet. Load a model and its architecture, memory split, and kernel mix are captured here automatically.</Empty>
      ) : !profile ? (
        <Empty>
          {loaded
            ? (graphError ? `Could not read the model profile: ${graphError}` : "Reading the model profile…")
            : `${label(selected)} has no saved profile yet. Load it once to capture its details.`}
        </Empty>
      ) : (
        <div className="flex flex-col gap-4">
          <div className="-mr-px -mb-px grid grid-cols-2 overflow-hidden rounded-xl border bg-background/40 sm:grid-cols-3 lg:grid-cols-6">
            {facts.map(([k, v]) => (
              <div key={k} className="min-w-0 border-r border-b px-4 py-2.5">
                <div className="truncate text-[11px] text-muted-foreground">{k}</div>
                <div className="num truncate text-sm font-medium" title={v}>{v}</div>
              </div>
            ))}
          </div>

          <div className="grid gap-4 xl:grid-cols-2">
            <div className="flex flex-col gap-3 rounded-xl border border-border/70 bg-background/40 p-3.5">
              <div className="flex items-baseline justify-between gap-2">
                <span className="text-xs font-semibold">Memory split</span>
                <span className="text-[11px] text-muted-foreground">on-card use</span>
              </div>
              {mem.length > 0 ? (
                <>
                  <PartBar parts={mem} className="h-2.5" />
                  <div className="grid grid-cols-[auto_1fr_auto] items-center gap-x-3 gap-y-1.5 text-xs">
                    {mem.map((p) => (
                      <div key={p.key} className="contents">
                        <span className="inline-flex items-center gap-1.5"><i className="size-2 rounded-full" style={{ background: p.color }} />{p.label}</span>
                        <div className="h-1.5 overflow-hidden rounded-full bg-muted"><div className="h-full rounded-full" style={{ width: (100 * p.value) / memMax + "%", background: p.color }} /></div>
                        <span className="num text-right text-muted-foreground">{p.text}</span>
                      </div>
                    ))}
                  </div>
                </>
              ) : (
                <div className="text-xs text-muted-foreground">This profile has no memory figures.</div>
              )}
              {profile.weightTiers && profile.weightTiers.host > 0 && (
                <div className="text-[11px] text-muted-foreground">
                  Host-pinned weights: <span className="num text-foreground">{fBytes(profile.weightTiers.host)}</span>
                  {profile.weightTiers.drive > 0 ? <> · drive-streamed: <span className="num text-foreground">{fBytes(profile.weightTiers.drive)}</span></> : null}
                </div>
              )}
            </div>

            <div className="flex flex-col gap-3 rounded-xl border border-border/70 bg-background/40 p-3.5">
              <div className="text-xs font-semibold">Kernels per pass</div>
              {families.length > 0 ? (
                <div className="grid grid-cols-[auto_1fr_auto] items-center gap-x-3 gap-y-1.5 text-xs">
                  {families.map((f, i) => (
                    <div key={f.name} className="contents">
                      <span className="truncate">{f.name}</span>
                      <div className="h-1.5 overflow-hidden rounded-full bg-muted"><div className="h-full rounded-full" style={{ width: (100 * f.launches) / famMax + "%", background: i < 7 ? `var(--series-${i + 1})` : "var(--idle)" }} /></div>
                      <span className="num text-right text-muted-foreground">{fNum(f.launches)}</span>
                    </div>
                  ))}
                </div>
              ) : (
                <div className="text-xs text-muted-foreground">No kernel counts in this profile.</div>
              )}
              {profile.libraries.length > 0 && (
                <div className="text-[11px] text-muted-foreground">
                  Libraries: <span className="num text-foreground">{profile.libraries.map((l) => `${l.name} ${fNum(l.launches)}`).join(" · ")}</span>
                </div>
              )}
            </div>
          </div>

          {profile.notes.length > 0 && (
            <ul className="flex flex-col gap-1.5 text-xs text-muted-foreground">
              {profile.notes.slice(0, 3).map((n, i) => <li key={i} className="border-l-2 border-border pl-2.5 leading-snug">{n}</li>)}
            </ul>
          )}

          <div className="flex flex-wrap items-center gap-2">
            <Button size="xs" variant="outline" render={<a href={hrefOf(selected, "details")} />}>Open Details</Button>
            <Button size="xs" variant="outline" onClick={() => downloadText(`${selected}-profile.json`, JSON.stringify({ model: selected, exported_at: new Date().toISOString(), ...profile }, null, 2), "application/json")}>
              <Download /> Profile (JSON)
            </Button>
            <span className="ml-auto text-[11px] text-muted-foreground">
              {loaded && liveProfile ? "Live" : "Saved"} · captured {timeLabel(new Date(profile.capturedAt).toISOString())}
            </span>
          </div>
        </div>
      )}
    </Panel>
  )
}

function ModelSignals({ fleetModels, names }: { fleetModels: FleetModel[]; names: Map<string, string> }) {
  const [picked, setPicked] = useState("")
  const candidates = fleetModels.filter((m) => !VIRTUAL_POOLS.has(m.id) && (m.state === "resident" || m.state === "loading") && (m.file || m.capabilities))
  const selected = candidates.some((m) => m.id === picked) ? picked : (candidates[0]?.id ?? "")
  const { data, error } = useFetched<HistoryBody<Stats>>(selected ? withModel("history", selected) : null, 10000)
  const lens = data?.live?.neuron_lens ?? null
  const label = (id: string) => names.get(id) ?? id
  const active = lens?.last_active_channels ?? []
  const channels = lens?.top_variance_channels ?? []

  return (
    <Panel
      title={<>{""}<Brain className="mr-1.5 inline size-4 text-primary" />Live model signals</>}
      description="Neuron and activation statistics from hidden-state readouts on a loaded model."
      action={candidates.length > 0 ? (
        <select
          value={selected}
          onChange={(e) => setPicked(e.target.value)}
          aria-label="Loaded model for live signals"
          className="h-8 max-w-[240px] rounded-md border border-border bg-background px-2 text-xs text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          {candidates.map((m) => <option key={m.id} value={m.id}>{label(m.id)}</option>)}
        </select>
      ) : undefined}
    >
      {candidates.length === 0 ? (
        <Empty>No model is loaded right now. Load a model, then send it a hidden-state readout to collect neuron statistics.</Empty>
      ) : error && !data ? (
        <Empty>{error}</Empty>
      ) : !lens || !lens.available ? (
        <Empty>This model does not report hidden-state neuron telemetry.</Empty>
      ) : lens.samples === 0 ? (
        <Empty>
          <div className="flex flex-col items-center gap-1.5">
            <span className="font-medium text-foreground">No hidden-state readouts yet for {label(selected)}.</span>
            <span>Neuron Lens fills in after this loaded model handles a hidden-state readout. Normal chat adds no overhead.</span>
          </div>
        </Empty>
      ) : (
        <div className="flex flex-col gap-4">
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-6">
            <SignalStat label="Hidden dim" value={String(lens.dim)} detail={`${lens.l2_norm_min.toFixed(2)}–${lens.l2_norm_max.toFixed(2)} norm range`} />
            <SignalStat label="Readouts" value={fNum(lens.samples)} detail="hidden-state samples" />
            <SignalStat label="Effective rank" value={lens.effective_rank_pr.toFixed(1)} detail="participation ratio" />
            <SignalStat label="Anisotropy" value={lens.anisotropy_mean_norm.toFixed(2)} detail="mean norm ratio" />
            <SignalStat label="Outlier ratio" value={`${lens.outlier_ratio.toFixed(1)}×`} detail="peak over typical" />
            <SignalStat label="Mean L2 norm" value={lens.l2_norm_mean.toFixed(2)} detail="residual scale" />
          </div>

          <div className="grid gap-4 xl:grid-cols-[1fr_1.25fr]">
            <div className="flex flex-col gap-3">
              {active.length > 0 && (
                <div>
                  <div className="mb-1.5 text-[10px] font-semibold tracking-[0.1em] text-muted-foreground uppercase">Last active channels</div>
                  <div className="flex flex-wrap gap-1.5">
                    {active.slice(0, 12).map((ch) => (
                      <span key={ch.channel} className="inline-flex items-center gap-1 rounded-full border border-border/70 bg-background/50 px-2 py-0.5 text-[11px]">
                        <span className="num font-medium">#{ch.channel}</span>
                        <span className="num text-muted-foreground">z {ch.z_score.toFixed(1)}</span>
                      </span>
                    ))}
                  </div>
                </div>
              )}
              <div className="flex flex-wrap gap-2">
                <Button size="xs" variant="outline" onClick={() => downloadText(`${selected}-neuron-lens.json`, JSON.stringify({ model: selected, exported_at: new Date().toISOString(), ...lens }, null, 2), "application/json")}>
                  <Download /> Neuron report (JSON)
                </Button>
                <Button size="xs" variant="outline" onClick={() => downloadText(`${selected}-neuron-channels.csv`, neuronChannelsCsv(lens), "text/csv")}>
                  <Download /> Channels (CSV)
                </Button>
              </div>
              <p className="text-xs leading-relaxed text-muted-foreground">
                High-variance channels respond most across readouts. Active rate shows how often a channel crossed the activity threshold. Use the CSV for dataset analysis or fine-tune planning.
              </p>
            </div>

            <div className="max-h-72 overflow-auto rounded-lg border border-border/70">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Channel</TableHead>
                    <TableHead className="text-right">Mean</TableHead>
                    <TableHead className="text-right">Std</TableHead>
                    <TableHead className="text-right">Max |x|</TableHead>
                    <TableHead>Active</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {channels.map((ch) => (
                    <TableRow key={ch.channel}>
                      <TableCell className="num text-xs font-medium">#{ch.channel}</TableCell>
                      <TableCell className="num text-right text-xs">{ch.mean.toFixed(3)}</TableCell>
                      <TableCell className="num text-right text-xs">{ch.std.toFixed(3)}</TableCell>
                      <TableCell className="num text-right text-xs">{ch.abs_max.toFixed(2)}</TableCell>
                      <TableCell>
                        <div className="flex items-center gap-2">
                          <div className="h-1.5 w-16 shrink-0 overflow-hidden rounded-full bg-muted">
                            <div className="h-full rounded-full bg-primary" style={{ width: `${Math.max(0, Math.min(100, ch.active_rate * 100))}%` }} />
                          </div>
                          <span className="num text-xs text-muted-foreground">{(ch.active_rate * 100).toFixed(0)}%</span>
                        </div>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          </div>
          {error && <div className="text-xs text-muted-foreground">Showing the last snapshot. Live refresh failed: {error}</div>}
        </div>
      )}
    </Panel>
  )
}

function SignalStat({ label, value, detail }: { label: string; value: string; detail: string }) {
  return (
    <div className="min-w-0 rounded-lg border border-border/70 bg-background/40 px-3 py-2">
      <div className="text-[10px] font-semibold tracking-[0.1em] text-muted-foreground uppercase">{label}</div>
      <div className="num mt-0.5 truncate text-lg leading-tight font-semibold">{value}</div>
      <div className="mt-0.5 truncate text-[11px] text-muted-foreground" title={detail}>{detail}</div>
    </div>
  )
}

function TrainingDataset({ names }: { names: Map<string, string> }) {
  const [threads, setThreads] = useState<ChatThread[]>(() => usableThreads(loadThreads()))
  const [selected, setSelected] = useState<Set<string>>(() => new Set(usableThreads(loadThreads()).map((t) => t.id)))
  const rows = buildDataset(threads, selected)
  const tokens = estimateDatasetTokens(rows)
  const jsonl = datasetJsonl(rows)

  const refresh = () => {
    const next = usableThreads(loadThreads())
    setThreads(next)
    setSelected(new Set(next.map((t) => t.id)))
  }
  const toggle = (id: string) => setSelected((prev) => {
    const next = new Set(prev)
    if (next.has(id)) next.delete(id)
    else next.add(id)
    return next
  })
  const exportFile = () => {
    if (jsonl) downloadText("empyrean-finetune-dataset.jsonl", jsonl, "application/x-ndjson")
  }

  return (
    <Panel
      title={<>{""}<Database className="mr-1.5 inline size-4 text-primary" />Fine-tune dataset</>}
      description="Build a local training file from your saved Studio chats. Nothing leaves this browser."
      action={<Button size="xs" variant="ghost" onClick={refresh}><RefreshCw /> Refresh</Button>}
    >
      {threads.length === 0 ? (
        <Empty>
          <div className="flex flex-col items-center gap-2">
            <span>No usable chats saved yet. Chat threads with at least one good answer appear here for dataset curation.</span>
            <Button size="xs" variant="outline" render={<a href={chatHref()} />}>Open Chat</Button>
          </div>
        </Empty>
      ) : (
        <div className="grid gap-4 xl:grid-cols-[1.4fr_1fr]">
          <div className="flex max-h-80 flex-col gap-1.5 overflow-auto pr-1">
            {threads.map((t) => {
              const row = buildFineTuneRow(t)
              const count = row?.messages.length ?? 0
              const tTokens = row ? estimateDatasetTokens([row]) : 0
              const on = selected.has(t.id)
              return (
                <label key={t.id} className={`flex cursor-pointer items-start gap-2.5 rounded-lg border px-3 py-2 transition-colors ${on ? "border-primary/35 bg-primary/[0.04]" : "border-border/60 bg-background/30 opacity-70"}`}>
                  <input type="checkbox" checked={on} onChange={() => toggle(t.id)} className="mt-0.5 size-3.5 shrink-0 accent-[var(--primary)]" aria-label={`Include conversation ${t.title}`} />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm font-medium">{t.title || "Untitled chat"}</span>
                    <span className="mt-0.5 flex flex-wrap gap-x-2 text-[11px] text-muted-foreground">
                      <span className="truncate">{names.get(t.modelId) ?? t.modelId}</span>
                      <span className="num">{count} turns</span>
                      <span className="num">~{compactTokens(tTokens)} tokens</span>
                      <span>{new Date(t.updatedAt).toLocaleDateString()}</span>
                    </span>
                  </span>
                </label>
              )
            })}
          </div>

          <div className="flex flex-col gap-3 rounded-xl border border-border/70 bg-background/40 p-3.5">
            <div className="grid grid-cols-3 gap-2">
              <DatasetStat label="Chats" value={String(rows.length)} />
              <DatasetStat label="Turns" value={String(rows.reduce((n, r) => n + r.messages.length, 0))} />
              <DatasetStat label="Est. tokens" value={compactTokens(tokens)} />
            </div>
            <p className="text-xs leading-relaxed text-muted-foreground">
              Exports OpenAI-style chat JSONL: one conversation per line with a <code className="rounded bg-muted px-1 py-0.5 text-[10px]">messages</code> array. Failed and empty replies are removed. Reasoning traces are left out.
            </p>
            <Button size="sm" disabled={!jsonl} onClick={exportFile}>
              <Download /> Download JSONL
            </Button>
            <div className="text-[11px] leading-relaxed text-muted-foreground">
              Keep chats focused and answers clean for better fine-tune results. Review each conversation before you train.
            </div>
          </div>
        </div>
      )}
    </Panel>
  )
}

function DatasetStat({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <div className="text-[10px] font-semibold tracking-[0.1em] text-muted-foreground uppercase">{label}</div>
      <div className="num mt-0.5 text-lg leading-tight font-semibold">{value}</div>
    </div>
  )
}
