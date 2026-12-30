// Empyrean Studio — Network & LAN / Tailscale / Hermes sharing.
// Keyless on trusted networks (no API-key lockouts, no key dialogs).
import { useState } from "react"
import { Activity, Check, Copy, Loader2 } from "lucide-react"
import { Panel } from "@/components/bits"
import { Button } from "@/components/ui/button"
import { endpoints, posture, snippets, type AccessFacts } from "@/lib/access"
import { useFetched } from "@/lib/fetched"
import { cn } from "@/lib/utils"

function CopyButton({ text, label }: { text: string; label?: string }) {
  const [done, setDone] = useState(false)
  return (
    <button
      type="button"
      data-sakuga="copy"
      aria-label={label ? `Copy ${label}` : "Copy"}
      className="inline-flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
      onClick={() => {
        const finish = () => {
          setDone(true)
          window.setTimeout(() => setDone(false), 1200)
        }
        if (navigator.clipboard?.writeText) navigator.clipboard.writeText(text).then(finish, finish)
        else finish()
      }}
    >
      {done ? <Check className="size-3.5 text-ok" /> : <Copy className="size-3.5" />}
    </button>
  )
}

const TONES: Record<string, string> = { ok: "var(--ok)", warn: "var(--warn)", bad: "var(--bad)" }

interface ProbeResult {
  ok: boolean
  latencyMs: number
  modelCount?: number
  error?: string
}

export function Access() {
  const { data, error } = useFetched<AccessFacts>("admin/access")
  const [picked, setPicked] = useState(0)
  const [probing, setProbing] = useState(false)
  const [probe, setProbe] = useState<ProbeResult | null>(null)

  if (error) return <div className="p-6 text-sm text-muted-foreground">The network status did not arrive: {error}</div>
  if (!data) return <div className="p-6 text-sm text-muted-foreground">Checking network interfaces…</div>

  const eps = endpoints(data)
  const pos = posture(data)
  const ep = eps[Math.min(picked, eps.length - 1)]
  const cmds = snippets(ep.url, data)

  const testEndpoint = async () => {
    setProbing(true)
    setProbe(null)
    const started = performance.now()
    try {
      const r = await fetch(`${ep.url}/v1/models`, { cache: "no-store" })
      const latencyMs = Math.round(performance.now() - started)
      if (!r.ok) {
        setProbe({ ok: false, latencyMs, error: `HTTP ${r.status} ${r.statusText}` })
        return
      }
      const body = (await r.json()) as { data?: unknown[] }
      setProbe({ ok: true, latencyMs, modelCount: Array.isArray(body.data) ? body.data.length : 0 })
    } catch (e) {
      setProbe({
        ok: false,
        latencyMs: Math.round(performance.now() - started),
        error: e instanceof Error ? e.message : "Connection failed",
      })
    } finally {
      setProbing(false)
    }
  }

  return (
    <div className="mx-auto flex max-w-3xl flex-col gap-4 p-4 md:p-6">
      <div>
        <h1 className="text-xl font-semibold tracking-tight">Connect &amp; API</h1>
        <p className="text-sm text-muted-foreground">
          Keyless OpenAI and Anthropic endpoints for your workstations, LAN, and Tailscale tailnet. Copy a client setup and use your fleet from any app.
        </p>
      </div>

      <Panel>
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex items-start gap-3">
            <span className="mt-1.5 size-2.5 shrink-0 rounded-full" style={{ background: TONES[pos.tone] }} />
            <div>
              <div className="text-sm font-medium">{pos.headline}</div>
              <div className="mt-0.5 text-xs text-muted-foreground">{pos.detail}</div>
            </div>
          </div>
          <Button size="sm" variant="outline" onClick={() => void testEndpoint()} disabled={probing}>
            {probing ? <Loader2 className="size-3.5 animate-spin" /> : <Activity className="size-3.5" />}
            Test Endpoint
          </Button>
        </div>
        {probe && (
          <div
            className={cn(
              "num mt-3 rounded-lg border px-3 py-2 text-xs",
              probe.ok ? "border-ok/40 bg-ok/10 text-ok" : "border-bad/40 bg-bad/10 text-bad",
            )}
          >
            {probe.ok
              ? `Reachable: ${ep.url}/v1/models answered in ${probe.latencyMs} ms with ${probe.modelCount} model${probe.modelCount === 1 ? "" : "s"}.`
              : `Probe failed for ${ep.url}/v1/models (${probe.latencyMs} ms): ${probe.error}`}
          </div>
        )}
      </Panel>

      <Panel title="Endpoints" description="Every address answering right now — click one to see copyable client setup.">
        <div className="flex flex-col divide-y">
          {eps.map((e, i) => (
            <button
              key={e.url}
              type="button"
              aria-pressed={i === picked}
              onClick={() => {
                setPicked(i)
                setProbe(null)
              }}
              className={cn(
                "flex items-center gap-3 px-1 py-2.5 text-left transition-colors hover:bg-accent/40",
                i === picked && "bg-accent/30",
              )}
            >
              <span
                className={cn(
                  "size-1.5 shrink-0 rounded-full",
                  i === picked ? "bg-primary" : "bg-transparent ring-1 ring-muted-foreground/40",
                )}
              />
              <span className="w-32 shrink-0 text-xs font-medium text-muted-foreground">{e.label}</span>
              <span className="num min-w-0 flex-1 truncate text-sm">{e.url}</span>
              <span className="hidden max-w-56 truncate text-xs text-muted-foreground lg:inline">{e.note}</span>
              <CopyButton text={e.url} label={`${e.label} URL`} />
            </button>
          ))}
        </div>
      </Panel>

      <Panel title="Client setup" description={`For ${ep.url} — paste straight into Hermes (omh), OpenAI SDKs, or curl.`}>
        <div className="flex flex-col gap-2">
          {cmds.map((c) => (
            <div key={c.label} className="flex items-center gap-3">
              <span className="w-32 shrink-0 text-xs text-muted-foreground">{c.label}</span>
              <code className="num min-w-0 flex-1 truncate rounded-md bg-muted px-2 py-1.5 text-xs" title={c.cmd}>
                {c.cmd}
              </code>
              <CopyButton text={c.cmd} label={c.label} />
            </div>
          ))}
        </div>
      </Panel>

      <p className="px-1 text-xs text-muted-foreground">
        Host <span className="num">{data.hostname || "local"}</span> · bind{" "}
        <span className="num">{data.bind_host || "(wildcard)"}</span> · port{" "}
        <span className="num">{data.port}</span> · keyless access enabled for trusted networks
        {data.allow_hosts?.length ? ` · allowed hosts: ${data.allow_hosts.join(", ")}` : ""}.
      </p>
    </div>
  )
}
