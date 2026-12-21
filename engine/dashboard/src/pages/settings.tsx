// Settings and diagnostics: memory sidecar status, server facts, session action log, and raw fleet JSON.
// API-key lockouts are retired — no browser key panel lives here.
import { useCallback, useEffect, useState } from "react"
import { Check, Copy, Loader2 } from "lucide-react"
import { Panel } from "@/components/bits"
import { Button } from "@/components/ui/button"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { actionLog, useActionVersion } from "@/lib/actions"
import { api } from "@/lib/api"
import { fClock, fDur } from "@/lib/format"
import { useFetched } from "@/lib/fetched"
import { fleet as fleetScope, useScope } from "@/lib/store"

export function Settings() {
  const scope = useScope(fleetScope)
  useActionVersion()
  const live = scope.live
  const entries = [...actionLog()].reverse()

  return (
    <div className="flex flex-col gap-4 p-4 md:p-6">
      <h1 className="text-xl font-semibold tracking-tight">Settings &amp; Diagnostics</h1>
      <FleetQolPanel />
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
  default_ttl?: string
  memory_configured?: boolean
  virtuals?: Array<{ id: string; members: string[] }>
  models?: Array<{ id: string; max_model_len: number }>
}

const TTL_PRESETS = [
  { value: "0", label: "Never (0)" },
  { value: "30m", label: "30m" },
  { value: "1h", label: "1h" },
  { value: "4h", label: "4h" },
]

const CTX_PRESETS = [
  { value: 65536, label: "64K (65536)" },
  { value: 131072, label: "128K (131072)" },
]

function FleetQolPanel() {
  const [data, setData] = useState<FleetSettingsData | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [status, setStatus] = useState<{ ok: boolean; msg: string } | null>(null)
  const [pickedModel, setPickedModel] = useState("")
  const [copiedId, setCopiedId] = useState<string | null>(null)

  const refresh = useCallback(() => {
    api<FleetSettingsData>("admin/settings")
      .then((d) => { setData(d); setError(null) })
      .catch((e: unknown) => { setError(e instanceof Error ? e.message : String(e)) })
  }, [])

  useEffect(() => {
    refresh()
    const timer = window.setInterval(() => { if (!document.hidden) refresh() }, 30000)
    return () => window.clearInterval(timer)
  }, [refresh])

  const models = data?.models ?? []
  const selectedId = pickedModel || models[0]?.id || ""
  const selectedModel = models.find((m) => m.id === selectedId)
  const activeTtl = data?.default_ttl ?? "0"

  const applySetting = async (payload: Record<string, unknown>, label: string) => {
    setSaving(true)
    setStatus(null)
    try {
      await api<{ ok: boolean; default_ttl?: string }>("admin/settings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      })
      setStatus({ ok: true, msg: `Saved and hot-reloaded: ${label}` })
      refresh()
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
      title="Fleet QoL controls"
      description="Live fleet.yaml settings — validates and hot-reloads without restarting the server"
    >
      {error && <div className="mb-3 text-xs text-bad">Could not load settings: {error}</div>}
      {!data && !error && <div className="text-sm text-muted-foreground">Loading fleet settings…</div>}
      {data && (
        <div className="flex flex-col gap-5 text-sm">
          {/* Idle Auto-Unload TTL */}
          <div className="flex flex-col gap-2">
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
          </div>

          {/* Per-Model Context Quick-Adjust */}
          {models.length > 0 && (
            <div className="flex flex-col gap-2 border-t pt-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <div className="font-medium">Per-model context window</div>
                  <div className="text-xs text-muted-foreground">
                    Adjust max-model-len and hot-reload (reconnect Hermes to clear cached values).
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <select
                    value={selectedId}
                    onChange={(e) => setPickedModel(e.target.value)}
                    aria-label="Select model for context adjustment"
                    className="h-8 rounded-lg border border-input bg-transparent px-2.5 text-xs outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 dark:bg-input/30"
                  >
                    {models.map((m) => (
                      <option key={m.id} value={m.id} className="bg-popover text-popover-foreground">
                        {m.id} ({m.max_model_len || "default"})
                      </option>
                    ))}
                  </select>
                  {CTX_PRESETS.map((p) => (
                    <Button
                      key={p.value}
                      size="sm"
                      variant={selectedModel?.max_model_len === p.value ? "default" : "outline"}
                      disabled={saving || !selectedId}
                      onClick={() =>
                        void applySetting(
                          { model: selectedId, max_model_len: p.value },
                          `${selectedId} max-model-len = ${p.value}`,
                        )
                      }
                    >
                      {p.label}
                    </Button>
                  ))}
                </div>
              </div>
            </div>
          )}

          {/* Role Aliases */}
          {data.virtuals && data.virtuals.length > 0 && (
            <div className="flex flex-col gap-2 border-t pt-4">
              <div>
                <div className="font-medium">Role aliases (virtual pools)</div>
                <div className="text-xs text-muted-foreground">
                  Point Hermes or Skygyard at <span className="font-mono">active</span> to reuse whatever model is already warm in VRAM without triggering a cold swap.
                </div>
              </div>
              <div className="flex flex-col divide-y rounded-lg border">
                {data.virtuals.map((v) => (
                  <div key={v.id} className="flex items-center justify-between gap-3 px-3 py-2 text-xs">
                    <div className="flex min-w-0 items-center gap-2">
                      <code className="shrink-0 rounded bg-muted px-1.5 py-0.5 font-medium">{v.id}</code>
                      <span className="truncate text-muted-foreground">{v.members.join(" → ")}</span>
                    </div>
                    <Button
                      size="sm"
                      variant="ghost"
                      className="h-6 px-2 text-xs"
                      onClick={() => copyAlias(v.id)}
                    >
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
              {saving ? "Validating & reloading fleet.yaml…" : status?.msg}
            </div>
          )}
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
