// Settings and the debug surface. Everything here is either about how this browser talks to the
// server (the key is the browser's, never the server's), or a read-only window into what the
// page already knows (the raw fleet object) or did (the session action log). Nothing here edits
// the server itself: fleet.yaml stays a text file edited with text surgery, validated by the
// engine — no free-form config editing lives in the browser.
import { useState } from "react"
import { Panel } from "@/components/bits"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { actionLog, useActionVersion } from "@/lib/actions"
import { auth } from "@/lib/api"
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
      <h1 className="text-xl font-semibold tracking-tight">Settings</h1>
      <div className="grid gap-4 xl:grid-cols-2">
        <AccessPanel />
        <MemoryPanel />
        <Panel title="This server" description="What the page is connected to">
          <dl className="grid grid-cols-[9rem_1fr] gap-x-3 gap-y-2 text-sm">
            <dt className="text-muted-foreground">Version</dt>
            <dd className="font-mono text-xs leading-5">{live?.version ?? "–"}</dd>
            <dt className="text-muted-foreground">Uptime</dt>
            <dd>{live ? fDur(live.uptime_s) : "–"}</dd>
            <dt className="text-muted-foreground">Models configured</dt>
            <dd>{live?.models.filter((m) => m.adapter !== true).length ?? "–"}</dd>
            <dt className="text-muted-foreground">Page data</dt>
            <dd className="text-muted-foreground">The overview reads /history, served from the sampler's memory — an open page costs the engine nothing.</dd>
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
                  <TableHead className="pr-4">Server's words</TableHead>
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

/** Long-term memory: whether the server augments chat at all, and what the sidecar holds. The
 * figures are the sidecar's own /memory/status, fetched and cached server-side at /admin/memory —
 * the browser cannot reach the sidecar itself (another origin, and the wrong loopback over
 * tailnet), so the engine answers for it. */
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
          Retrieval and forgetting are deliberate operator acts: <span className="font-mono">scripts/rad-memory ask</span> and
          <span className="font-mono"> forget</span> on the server, or radtui's Settings tab.
        </p>
      </div>
    </Panel>
  )
}

/** The browser's own key: set it, clear it, never display it. */
function AccessPanel() {
  const [, bump] = useState(0)
  const [value, setValue] = useState("")
  const [editing, setEditing] = useState(false)
  const has = !!auth.key
  return (
    <Panel title="Access" description="This browser's API key — stored in this browser only, never shown after saving">
      <div className="flex flex-col gap-3 text-sm">
        <div className="flex items-center gap-2">
          <span className={`inline-flex size-2 rounded-full ${has ? "bg-ok" : "bg-muted-foreground"}`} />
          {has ? "A key is saved in this browser" : "No key saved in this browser"}
        </div>
        {editing ? (
          <form
            className="flex items-center gap-2"
            onSubmit={(e) => {
              e.preventDefault()
              auth.set(value.trim())
              setValue("")
              setEditing(false)
              bump((n) => n + 1)
            }}
          >
            <Input type="password" autoFocus value={value} onChange={(e) => setValue(e.target.value)} placeholder="API key" autoComplete="off" className="h-8 max-w-72" />
            <Button size="sm" type="submit" disabled={!value.trim()}>Save</Button>
            <Button size="sm" variant="ghost" type="button" onClick={() => { setEditing(false); setValue("") }}>Cancel</Button>
          </form>
        ) : (
          <div className="flex gap-2">
            <Button size="sm" variant="outline" onClick={() => setEditing(true)}>{has ? "Replace key" : "Enter key"}</Button>
            {has && (
              <Button size="sm" variant="ghost" onClick={() => { auth.set(""); bump((n) => n + 1) }}>
                Forget key
              </Button>
            )}
          </div>
        )}
        <p className="text-xs text-muted-foreground">
          Telemetry mode, conversion and memory controls live in radtui and fleet.yaml; this page covers only what the browser itself owns.
        </p>
      </div>
    </Panel>
  )
}

/** The raw fleet object, exactly as the sampler last reported it. */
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
