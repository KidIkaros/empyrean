/* The keyring management surface — the dashboard half of radtui's keys subview. Keys are
 * born server-side with 256 bits of entropy, digested at rest, shown here exactly once.
 * Everything the operator sees is the truth of the ring: the scope, the use, and the
 * invariant refusals in the engine's own words. The panel is a humble shell — the parsing,
 * taxonomy, and invariant shadows live in lib/keys.ts where the tests pin them. */
import { useCallback, useEffect, useState } from "react"
import { Copy, Check, KeyRound, Plus, RefreshCw, Trash2 } from "lucide-react"
import { api, HttpError } from "@/lib/api"
import {
  fmtKeyTime,
  keyNameValid,
  outcomeLine,
  outcomeOf,
  parseKeyList,
  parseMinted,
  revokeBlock,
  revokeBlockLine,
  type KeyInfo,
  type KeyScope,
} from "@/lib/keys"
import { Panel } from "@/components/bits"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { cn } from "@/lib/utils"

function CopyKeyButton({ text }: { text: string }) {
  const [done, setDone] = useState(false)
  return (
    <button
      type="button"
      data-sakuga="copy"
      aria-label={done ? "Copied" : "Copy key"}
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

/* The error line the panel carries: an outcome kind plus the engine's own words when it
 * spoke. Null when the last answer was clean. */
interface PanelError {
  line: string
}

export function KeysPanel() {
  const [keys, setKeys] = useState<KeyInfo[] | null>(null)
  const [error, setError] = useState<PanelError | null>(null)
  const [busy, setBusy] = useState(false)
  const [mintOpen, setMintOpen] = useState(false)
  const [mintName, setMintName] = useState("")
  const [mintScope, setMintScope] = useState<KeyScope>("service")
  const [shownOnce, setShownOnce] = useState<{ name: string; plaintext: string } | null>(null)
  const [notice, setNotice] = useState("")
  const [confirmRevoke, setConfirmRevoke] = useState("")

  const load = useCallback(async () => {
    try {
      const payload = await api<unknown>("admin/keys")
      const list = parseKeyList(payload)
      if (list === null) setError({ line: "the fleet's answer was not the keyring contract" })
      else {
        setKeys(list)
        setError(null)
      }
    } catch (e) {
      const status = e instanceof HttpError ? e.status : null
      const msg = e instanceof Error ? e.message : ""
      setError({ line: outcomeLine(outcomeOf(status, { list: true }), msg) })
    }
  }, [])

  useEffect(() => { void load() }, [load])

  /* Every mutation lands its outcome the same way: the shown-once plaintext when the
   * answer carries one, the engine's own remedy words when it refuses, and a reload of
   * the ring's truth either way. */
  const runMutation = useCallback(async (work: () => Promise<unknown>, verb: string) => {
    if (busy) return
    setBusy(true)
    try {
      const payload = await work()
      const minted = parseMinted(payload)
      if (minted) {
        setShownOnce({ name: minted.info.name, plaintext: minted.plaintext })
        setNotice(`${minted.info.name} ${verb} — the key is shown once, copy it now`)
      } else {
        setNotice(verb)
      }
      setError(null)
    } catch (e) {
      const status = e instanceof HttpError ? e.status : null
      const msg = e instanceof Error ? e.message : ""
      setError({ line: outcomeLine(outcomeOf(status), msg) })
    } finally {
      setBusy(false)
      void load()
    }
  }, [busy, load])

  const mint = () => {
    if (!keyNameValid(mintName)) return
    setMintOpen(false)
    void runMutation(
      () => api("admin/keys", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: mintName, scope: mintScope }),
      }),
      `minted (${mintScope})`,
    ).then(() => setMintName(""))
  }

  const rotate = (name: string) => {
    void runMutation(
      () => api(`admin/keys/${encodeURIComponent(name)}/rotate`, { method: "POST" }),
      "rotated — the old material is dead",
    )
  }

  const revoke = (name: string) => {
    setConfirmRevoke("")
    void runMutation(
      () => api(`admin/keys/${encodeURIComponent(name)}`, { method: "DELETE" }),
      `${name} revoked`,
    ).then(() => {
      if (shownOnce?.name === name) setShownOnce(null)
    })
  }

  return (
    <Panel
      title="Keys — the fleet's keyring"
      description="Minted server-side, scoped, shown once. Operator keys answer every route; service keys answer inference only."
      action={
        <Button size="sm" variant="outline" onClick={() => { setMintScope(keys && keys.length === 0 ? "operator" : "service"); setMintOpen(true) }}>
          <Plus className="size-3.5" /> Mint a key
        </Button>
      }
    >
      <div className="flex flex-col gap-3">
        {error && <div className="rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-xs" style={{ color: "var(--warn)" }}>{error.line}</div>}
        {notice && !error && <div className="text-xs text-muted-foreground">{notice}</div>}

        {shownOnce && (
          <div className="rounded-md border px-3 py-2.5" style={{ borderColor: "var(--warn)", background: "color-mix(in oklab, var(--warn) 8%, transparent)" }}>
            <div className="flex items-center gap-2">
              <KeyRound className="size-3.5 shrink-0" style={{ color: "var(--warn)" }} />
              <code className="num min-w-0 flex-1 truncate text-xs font-medium">{shownOnce.plaintext}</code>
              <CopyKeyButton text={shownOnce.plaintext} />
            </div>
            <div className="mt-1 text-xs" style={{ color: "var(--warn)" }}>
              {shownOnce.name}: this is the only time the plaintext exists anywhere — copy it into the client that will hold it.
            </div>
          </div>
        )}

        {keys === null && !error && <div className="text-xs text-muted-foreground">asking the fleet what the ring holds…</div>}
        {keys !== null && keys.length === 0 && !error && (
          <div className="text-xs text-muted-foreground">
            The ring is empty — this fleet has no keys yet. Mint the operator key first: the gate closes the moment it exists.
          </div>
        )}

        {keys !== null && keys.length > 0 && (
          <div className="flex flex-col divide-y">
            {keys.map((k) => {
              const block = revokeBlock(keys, k.name)
              const confirming = confirmRevoke === k.name
              return (
                <div key={k.name} className="flex items-center gap-3 px-1 py-2">
                  <span className="min-w-0 flex-1 truncate text-sm font-medium">{k.name}</span>
                  <span
                    className="shrink-0 rounded-md px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wide"
                    style={k.scope === "operator"
                      ? { background: "color-mix(in oklab, var(--warn) 15%, transparent)", color: "var(--warn)" }
                      : { background: "var(--muted)", color: "var(--muted-foreground)" }}
                  >
                    {k.scope}
                  </span>
                  <span className="num hidden w-32 shrink-0 text-xs text-muted-foreground sm:inline" title={`minted ${fmtKeyTime(k.created)}`}>
                    used {fmtKeyTime(k.last_used)}
                  </span>
                  <Button size="sm" variant="ghost" className="h-7 px-2 text-xs" disabled={busy} onClick={() => rotate(k.name)} title="rotate: new material atomically, the old dies">
                    <RefreshCw className="size-3" /> rotate
                  </Button>
                  {confirming ? (
                    <span className="flex items-center gap-1">
                      <Button size="sm" variant="destructive" className="h-7 px-2 text-xs" disabled={busy} onClick={() => revoke(k.name)}>
                        confirm revoke
                      </Button>
                      <Button size="sm" variant="ghost" className="h-7 px-2 text-xs" onClick={() => setConfirmRevoke("")}>
                        cancel
                      </Button>
                    </span>
                  ) : (
                    <Button
                      size="sm" variant="ghost" className="h-7 px-2 text-xs" disabled={busy}
                      title={block ? revokeBlockLine(block) : "revoke: the key dies immediately"}
                      onClick={() => { if (!block) setConfirmRevoke(k.name); else setError({ line: revokeBlockLine(block) }) }}
                    >
                      <Trash2 className="size-3" /> revoke
                    </Button>
                  )}
                </div>
              )
            })}
          </div>
        )}

        <p className="text-xs text-muted-foreground">
          The ring never empties and the last operator never leaves — create-then-revoke. Retiring the ring itself is deleting the file on the box, a deliberately physical act.
        </p>
      </div>

      <Dialog open={mintOpen} onOpenChange={setMintOpen}>
        <DialogContent>
          <form onSubmit={(e) => { e.preventDefault(); mint() }} className="contents">
            <DialogHeader>
              <DialogTitle className="flex items-center gap-2"><KeyRound className="size-4" />Mint a key</DialogTitle>
              <DialogDescription>
                Server-generated, 256 bits — the plaintext shows exactly once, here, after the mint.
              </DialogDescription>
            </DialogHeader>
            <div className="flex flex-col gap-3 py-2">
              <label className="flex flex-col gap-1.5 text-xs text-muted-foreground">
                Name — who or what holds this key (laptop, ci-runner, hermes)
                <Input value={mintName} onChange={(e) => setMintName(e.target.value)} placeholder="laptop" autoFocus />
              </label>
              {mintName && !keyNameValid(mintName) && (
                <div className="text-xs" style={{ color: "var(--warn)" }}>names are 1–64 characters of A–Z a–z 0–9 . _ -</div>
              )}
              <div className="flex items-center gap-2">
                {(["service", "operator"] as const).map((s) => (
                  <button
                    key={s}
                    type="button"
                    aria-pressed={mintScope === s}
                    onClick={() => setMintScope(s)}
                    className={cn(
                      "rounded-md border px-3 py-1.5 text-xs transition-colors",
                      mintScope === s ? "border-primary bg-accent font-medium" : "text-muted-foreground hover:bg-accent/50",
                    )}
                  >
                    {s}
                  </button>
                ))}
                <span className="text-xs text-muted-foreground">
                  {mintScope === "operator" ? "full access — hold it like root" : "inference only — it can never administer"}
                </span>
              </div>
            </div>
            <DialogFooter>
              <Button type="submit" disabled={!keyNameValid(mintName) || busy}>Mint</Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </Panel>
  )
}
