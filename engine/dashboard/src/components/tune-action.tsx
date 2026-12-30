// One-click measured auto-tune for a local model, with a safety gate: tuning unloads the fleet
// and reloads it. Never start it while requests are in flight, and always say what will pause.
import { useState } from "react"
import { AlertTriangle, Gauge, Loader2 } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import type { FleetModel } from "@/lib/api"
import { fBytes, fNum } from "@/lib/format"
import { startOnboardJob } from "@/lib/hub"
import { displayNameOf, hasOwnName } from "@/lib/names"
import { drafterLabel, profileOf, type ModelProfile } from "@/lib/profile"
import { fleet as fleetScope, useScope } from "@/lib/store"
import { hubJobsHref } from "@/lib/ui"

export function AutoTuneButton({
  model,
  className,
  disabled = false,
  navigateOnStart = true,
  onStarted,
}: {
  model: FleetModel
  className?: string
  disabled?: boolean
  navigateOnStart?: boolean
  onStarted?: () => void
}) {
  const scope = useScope(fleetScope)
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [profile, setProfile] = useState<ModelProfile | null>(null)

  const models = (scope.live?.models ?? []).filter((m) => m.adapter !== true)
  const inFlight = models.reduce((a, m) => a + (m.in_flight ?? 0), 0)
  const waiting = models.reduce((a, m) => a + (m.waiting ?? 0), 0)
  const activeWork = inFlight + waiting

  const start = () => {
    setBusy(true)
    setError(null)
    startOnboardJob({ mode: "tune", target: model.id, fast: false })
      .then(() => {
        setBusy(false)
        setOpen(false)
        onStarted?.()
        if (navigateOnStart) window.location.hash = hubJobsHref
      })
      .catch((e) => {
        setError(e instanceof Error ? e.message : String(e))
        setBusy(false)
      })
  }

  return (
    <span className={className} onClick={(e) => e.stopPropagation()}>
      <Tooltip>
        <TooltipTrigger render={
          <span>
            <Button size="xs" variant="outline" disabled={disabled || busy} onClick={() => { setError(null); setProfile(profileOf(model.id)); setOpen(true) }}>
              {busy ? <Loader2 className="size-3 animate-spin" /> : <Gauge className="size-3" />}
              Auto-tune
            </Button>
          </span>
        } />
        <TooltipContent className="max-w-72">
          Measure the fastest settings for this model on this machine. You will see what pauses before it starts.
        </TooltipContent>
      </Tooltip>
      {error && !open && <span className="ml-1.5 text-xs text-bad" title={error}>{error}</span>}

      <Dialog open={open} onOpenChange={(next) => { if (!busy) setOpen(next) }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <Gauge className="size-4 text-primary" />
              Auto-tune {displayNameOf(model)}?
            </DialogTitle>
            <DialogDescription>
              Auto-tune measures the fastest settings for this model on this machine. It unloads the fleet and reloads it while it runs.
            </DialogDescription>
          </DialogHeader>
          <div className="flex flex-col gap-2 text-sm text-muted-foreground">
            {hasOwnName(model) && <span className="num text-xs">{model.id}</span>}
            {profile && (
              <div className="rounded-lg border bg-muted/20 px-3 py-2 text-xs">
                <div className="text-[10px] font-semibold tracking-[0.1em] text-muted-foreground uppercase">Model profile</div>
                <div className="mt-1 grid grid-cols-2 gap-x-4 gap-y-1">
                  <span>Architecture <span className="num font-medium text-foreground">{profile.arch || "–"}{profile.quant ? " · " + profile.quant : ""}</span></span>
                  <span>Shape <span className="num font-medium text-foreground">{fNum(profile.layers)} layers × {fNum(profile.width)}</span></span>
                  <span>Context <span className="num font-medium text-foreground">{fNum(profile.maxContext)}</span></span>
                  <span>Drafter <span className="num font-medium text-foreground">{drafterLabel(profile)}</span></span>
                  <span>Weights <span className="num font-medium text-foreground">{fBytes(profile.weightBytes)}</span></span>
                  <span>KV cache <span className="num font-medium text-foreground">{fBytes(profile.kvBytes)}</span></span>
                </div>
              </div>
            )}
            <div className="rounded-lg border border-warn/40 bg-warn/10 px-3 py-2 text-xs">
              <div className="flex items-center gap-1.5 font-medium text-warn">
                <AlertTriangle className="size-3.5 shrink-0" />
                Loaded models will pause while tuning runs.
              </div>
              <div className="mt-1 leading-relaxed text-foreground/80">
                Loaded models pause and reload after tuning finishes. Open chats and other apps may pause until it is done.
              </div>
            </div>
            {activeWork > 0 && (
              <div className="rounded-lg border border-warn/50 bg-warn/15 px-3 py-2 text-xs font-medium text-warn">
                {activeWork} request{activeWork === 1 ? " is" : "s are"} in flight or waiting. Wait for active work to finish before starting auto-tune.
              </div>
            )}
            {error && <div className="rounded-lg border border-bad/40 bg-bad/10 px-3 py-2 text-xs text-bad">{error}</div>}
          </div>
          <DialogFooter>
            <Button variant="ghost" disabled={busy} onClick={() => setOpen(false)}>Cancel</Button>
            <Button disabled={busy || activeWork > 0} onClick={start}>
              {busy ? <Loader2 className="size-3.5 animate-spin" /> : <Gauge className="size-3.5" />}
              Start auto-tune
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </span>
  )
}
