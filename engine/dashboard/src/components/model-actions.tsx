// The buttons that operate one fleet model, and the confirm dialog park/unload must pass through.
// One component serves both the overview table and the model page header so the two surfaces can
// never disagree about what is offered, what is disabled, or what a click means.
//
// Rules (deliberate, mirroring the operator's runbook):
//  - choose needs no confirm: the retirement it triggers is graceful (drained, cache-saved),
//    reversible, and the button's tooltip says what it means. It replaced plain load in the pin
//    era — a load that cannot evict the pinned resident was a button that only ever refused.
//  - pin/unpin need no confirm: they are synchronous and idempotent.
//  - park and unload always confirm: both end service for the model, and on this hardware every
//    transition is compute-queue lifecycle, the risk unit — nobody should start one by accident.
//  - unload is refused at the button when the model is pinned, because the server would 409 it
//    anyway; the control says why instead of letting the operator walk into the refusal.
//  - while anything is in flight for the model every button disables: the fleet state, polled
//    all the time, is the only truthful progress indicator.
import { useState } from "react"
import { MessageSquare } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { actionLog, pendingActionFor, runFleetAction, useActionVersion, type FleetAction } from "@/lib/actions"
import type { FleetModel } from "@/lib/api"
import { fBytes, fDur } from "@/lib/format"
import { displayNameOf, hasOwnName } from "@/lib/names"
import { chatHref } from "@/lib/ui"

/** What the buttons of one model are right now, and the confirmation the destructive ones pass
 * through. Rendered compactly; onClick propagation stops here so a row click still navigates.
 * Default action is unpinned `load` so the fleet swaps dynamically instead of pinning models. */
export function ModelActions({ model, compact = false }: { model: FleetModel; compact?: boolean }) {
  useActionVersion()
  const [confirming, setConfirming] = useState<"park" | "unload" | null>(null)
  const [error, setError] = useState<string | null>(null)
  const pending = pendingActionFor(model.id, model)
  const busy = pending !== null || !!model.doing
  const inflight = model.in_flight ?? 0

  const fire = (action: FleetAction) => {
    setError(null)
    void runFleetAction(model.id, action, model).then((ok) => {
      if (!ok) {
        // The refusal's words are already in the session log; keep the latest beside the buttons too.
        const last = actionLog()[actionLog().length - 1]
        if (last && last.model === model.id && !last.ok) setError(last.message)
      }
    })
  }

  const state = model.state
  const canLoad = !busy && (state === "cold" || state === "failed" || state === "parked")
  const canPark = !busy && state === "resident"
  const pinned = !!model.pinned
  const canUnload = !busy && (state === "resident" || state === "parked") && !pinned
  const canPin = !busy && !pinned && (state === "resident" || state === "cold" || state === "parked")
  const loadLabel = state === "parked" ? "Restore" : "Load"

  if (model.adapter) return null

  return (
    <span className="inline-flex flex-wrap items-center gap-1" onClick={(e) => e.stopPropagation()}>
      {busy && <span className="mr-1 text-xs text-muted-foreground">{pending ? `${pending}…` : (model.doing ?? "working…")}</span>}
      {canLoad && (
        <Tooltip>
          <TooltipTrigger render={<span><Button size="xs" variant="outline" onClick={() => fire("load")}>{loadLabel}</Button></span>} />
          <TooltipContent>Load this model dynamically (unpinned — swaps out cleanly when you use another)</TooltipContent>
        </Tooltip>
      )}
      {!compact && (
        <Button size="xs" variant="ghost" render={<a href={chatHref(model.id)} />}>
          <MessageSquare className="size-3" />
          Chat
        </Button>
      )}
      {!compact && canPark && <Button size="xs" variant="outline" onClick={() => setConfirming("park")}>Park</Button>}
      {state === "resident" || state === "parked" ? (
        pinned ? (
          <Tooltip>
            <TooltipTrigger render={<span><Button size="xs" variant="outline" disabled>Unload</Button></span>} />
            <TooltipContent>Pinned models are never unloaded — unpin first</TooltipContent>
          </Tooltip>
        ) : (
          canUnload && <Button size="xs" variant="destructive" onClick={() => setConfirming("unload")}>Unload</Button>
        )
      ) : null}
      {!compact && canPin && (
        <Tooltip>
          <TooltipTrigger render={<span><Button size="xs" variant="ghost" onClick={() => fire("pin")}>Pin</Button></span>} />
          <TooltipContent>Optional: lock this model in VRAM so nothing else evicts it</TooltipContent>
        </Tooltip>
      )}
      {pinned && !busy && <Button size="xs" variant="ghost" onClick={() => fire("unpin")}>Unpin</Button>}
      {error && <span className="max-w-72 truncate text-xs text-bad" title={error}>{error}</span>}

      <Dialog open={confirming !== null} onOpenChange={(open) => { if (!open) setConfirming(null) }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{confirming === "park" ? `Park ${displayNameOf(model)}?` : `Unload ${displayNameOf(model)}?`}</DialogTitle>
            <DialogDescription>
              {confirming === "park" ? "Parking ends this model's service while keeping it warm." : "Unloading fully stops this model."}
            </DialogDescription>
          </DialogHeader>
          <div className="flex flex-col gap-2 text-sm text-muted-foreground">
            {hasOwnName(model) && <span className="num text-xs">{model.id}</span>}
            {confirming === "park" ? (
              <span>
                Parking moves the model's memory to host RAM and frees its VRAM, keeping its state warm for a fast restore.
                {model.host_bytes ? ` It will hold about ${fBytes(model.host_bytes)} of host memory.` : ""}
              </span>
            ) : (
              <span>
                Unloading fully stops the model and frees its memory. Its warm state and prefix cache in memory are lost;
                {model.load_seconds ? ` loading it back took ${fDur(model.load_seconds)} last time.` : " loading it back takes seconds to a minute depending on storage."}
              </span>
            )}
            {inflight > 0 && (
              <span className="font-medium text-warn">
                {inflight} request{inflight === 1 ? "" : "s"} in flight — the server drains them first and may refuse with busy on a long drain.
              </span>
            )}
          </div>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setConfirming(null)}>Cancel</Button>
            <Button
              variant={confirming === "unload" ? "destructive" : "default"}
              onClick={() => {
                const action = confirming
                setConfirming(null)
                if (action) fire(action)
              }}
            >
              {confirming === "park" ? "Park it" : "Unload it"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </span>
  )
}
