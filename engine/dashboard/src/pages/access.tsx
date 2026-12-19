// How the server can be reached — the dashboard half of the TUI's network access view. The
// engine answers the facts through /admin/access (it alone can enumerate interfaces); this
// page derives endpoints, client snippets and the security posture from them. What it cannot
// do is CHANGE anything: rebinding is a server restart, and a page the server serves cannot
// restart the server. That control stays with radtui, and the page says so.
import { useState } from "react"
import { Check, Copy } from "lucide-react"
import { Panel } from "@/components/bits"
import { KeysPanel } from "@/components/keys-panel"
import { endpoints, posture, snippets, type AccessFacts } from "@/lib/access"
import { useFetched } from "@/lib/fetched"
import { cn } from "@/lib/utils"

function CopyButton({ text, label }: { text: string; label?: string }) {
  const [done, setDone] = useState(false)
  return (
    <button
      type="button"
      aria-label={label ? `Copy ${label}` : "Copy"}
      className="inline-flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
      onClick={() => {
        const finish = () => { setDone(true); window.setTimeout(() => setDone(false), 1200) }
        if (navigator.clipboard?.writeText) navigator.clipboard.writeText(text).then(finish, finish)
        else finish()
      }}
    >
      {done ? <Check className="size-3.5 text-ok" /> : <Copy className="size-3.5" />}
    </button>
  )
}

const TONES: Record<string, string> = { ok: "var(--ok)", warn: "var(--warn)", bad: "var(--bad)" }

export function Access() {
  const { data, error } = useFetched<AccessFacts>("admin/access")
  const [picked, setPicked] = useState(0)

  if (error) return <div className="p-6 text-sm text-muted-foreground">The access facts did not arrive: {error}</div>
  if (!data) return <div className="p-6 text-sm text-muted-foreground">Asking the engine how it can be reached…</div>

  const eps = endpoints(data)
  const pos = posture(data)
  const ep = eps[Math.min(picked, eps.length - 1)]
  const cmds = snippets(ep.url, data)

  return (
    <div className="mx-auto flex max-w-3xl flex-col gap-4 p-4 md:p-6">
      <Panel>
        <div className="flex items-start gap-3">
          <span className="mt-1.5 size-2.5 shrink-0 rounded-full" style={{ background: TONES[pos.tone] }} />
          <div>
            <div className="text-sm font-medium">{pos.headline}</div>
            <div className="mt-0.5 text-xs text-muted-foreground">{pos.detail}</div>
          </div>
        </div>
      </Panel>

      <KeysPanel />

      <Panel title="Endpoints" description="The URLs that answer, derived from the bind — not guessed.">
        <div className="flex flex-col divide-y">
          {eps.map((e, i) => (
            <button
              key={e.url}
              type="button"
              onClick={() => setPicked(i)}
              className={cn("flex items-center gap-3 px-1 py-2.5 text-left transition-colors hover:bg-accent/40", i === picked && "bg-accent/30")}
            >
              <span className={cn("size-1.5 shrink-0 rounded-full", i === picked ? "bg-primary" : "bg-transparent ring-1 ring-muted-foreground/40")} />
              <span className="w-28 shrink-0 text-xs text-muted-foreground">{e.label}</span>
              <span className="num min-w-0 flex-1 truncate text-sm">{e.url}</span>
              <span className="hidden max-w-56 truncate text-xs text-muted-foreground lg:inline">{e.note}</span>
              <CopyButton text={e.url} label={`${e.label} URL`} />
            </button>
          ))}
        </div>
      </Panel>

      <Panel title="Client setup" description={`For ${ep.url} — paste into the client that talks to the fleet.`}>
        <div className="flex flex-col gap-2">
          {cmds.map((c) => (
            <div key={c.label} className="flex items-center gap-3">
              <span className="w-32 shrink-0 text-xs text-muted-foreground">{c.label}</span>
              <code className="num min-w-0 flex-1 truncate rounded-md bg-muted px-2 py-1.5 text-xs" title={c.cmd}>{c.cmd}</code>
              <CopyButton text={c.cmd} label={c.label} />
            </div>
          ))}
        </div>
      </Panel>

      <p className="px-1 text-xs text-muted-foreground">
        Bind host <span className="num">{data.bind_host || "(wildcard)"}</span> · port <span className="num">{data.port}</span> ·{" "}
        {data.keyed ? "API key required" : "no API key configured"}
        {data.keyless_remote_access ? " · keyless remote read access ON" : ""}. Changing where the server listens means restarting it — that is radtui's network tab, not a page the server itself serves.
      </p>
    </div>
  )
}
