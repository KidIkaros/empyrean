/* What the access page makes of the fleet's keyring. The engine answers WHAT IS through
 * /admin/keys — digests at rest, plaintext shown once at birth; everything here is
 * derivation and defense: parsing that assumes a broken or hostile answer, the outcome
 * taxonomy that turns status codes into operator language, and the client-side shadow of
 * the ring's invariants so the page can say WHY before the server has to. Pure — the
 * tests pin every boundary, because the TUI's mutation audit taught what unasserted
 * defensive code costs. */

export type KeyScope = "operator" | "service"

export interface KeyInfo {
  name: string
  scope: KeyScope
  created: number
  last_used: number
}

/* The defensive parse: anything short of the whole shape is not a key — null entries,
 * missing halves, wrong types all reject cleanly rather than throwing or passing
 * half-real data into the page. Timestamps coerce to exactly 0 when absent or
 * mistyped: the display's contract is "never", not NaN. */
export function parseKeyInfo(raw: unknown): KeyInfo | null {
  if (typeof raw !== "object" || raw === null) return null
  const o = raw as Record<string, unknown>
  if (typeof o.name !== "string" || !o.name) return null
  if (o.scope !== "operator" && o.scope !== "service") return null
  return {
    name: o.name,
    scope: o.scope,
    created: typeof o.created === "number" ? o.created : 0,
    last_used: typeof o.last_used === "number" ? o.last_used : 0,
  }
}

export function parseKeyList(payload: unknown): KeyInfo[] | null {
  if (typeof payload !== "object" || payload === null) return null
  const data = (payload as { data?: unknown }).data
  if (!Array.isArray(data)) return null
  const out: KeyInfo[] = []
  for (const entry of data) {
    const info = parseKeyInfo(entry)
    if (!info) return null
    out.push(info)
  }
  return out
}

export interface MintedKey {
  info: KeyInfo
  plaintext: string
}

/* A mint/rotate answer carries the plaintext exactly here, exactly once. An empty-string
 * key is not a key — the shown-once box must never present nothing. */
export function parseMinted(payload: unknown): MintedKey | null {
  if (typeof payload !== "object" || payload === null) return null
  const o = payload as Record<string, unknown>
  if (typeof o.key !== "string" || !o.key) return null
  const info = parseKeyInfo(o)
  if (!info) return null
  return { info, plaintext: o.key }
}

/* The outcome taxonomy: each failure class means something different to the operator,
 * so the page never reduces them to one red string. The engine's own message is the
 * remedy text — the invariants' refusals say what to do next, whole. */
export type KeysOutcome =
  | { kind: "ok" }
  | { kind: "unavailable" }
  | { kind: "pre-keyring" }
  | { kind: "unauthorized" }
  | { kind: "forbidden" }
  | { kind: "refused" }      /* 400/409 — the message carries the remedy */
  | { kind: "error" }

/* 404 means different things by operation: on the LIST route it says the binary predates
 * the keyring at all; on a mutation it says the named key is absent — a refusal whose
 * engine message already says so. */
export function outcomeOf(status: number | null, opts?: { list?: boolean }): KeysOutcome {
  if (status === null) return { kind: "unavailable" }
  if (status === 401) return { kind: "unauthorized" }
  if (status === 403) return { kind: "forbidden" }
  if (status === 404) return opts?.list ? { kind: "pre-keyring" } : { kind: "refused" }
  if (status === 400 || status === 409) return { kind: "refused" }
  if (status >= 200 && status < 300) return { kind: "ok" }
  return { kind: "error" }
}

export function outcomeLine(outcome: KeysOutcome, engineMessage: string): string {
  switch (outcome.kind) {
    case "unavailable":
      return "the fleet did not answer — is it serving?"
    case "pre-keyring":
      return "this fleet binary predates the keyring — redeploy the current engine"
    case "unauthorized":
      return "the key this browser holds did not open the gate — minting needs an operator key"
    case "forbidden":
      return "key management is operator-scope work — this browser's key is service scope"
    case "refused":
      return engineMessage
    default:
      return engineMessage || "the fleet's answer was not the keyring contract"
  }
}

/* The client-side shadow of the ring's invariants — so the page can say why BEFORE the
 * round trip. The server stays authoritative; these exist so the common cases read as
 * guidance instead of refusal. */
export type RevokeBlock = "last-key" | "last-operator" | null

export function revokeBlock(keys: KeyInfo[], name: string): RevokeBlock {
  const target = keys.find((k) => k.name === name)
  if (!target) return null
  if (keys.length === 1) return "last-key"
  if (target.scope === "operator" && keys.filter((k) => k.scope === "operator").length === 1)
    return "last-operator"
  return null
}

export function revokeBlockLine(block: Exclude<RevokeBlock, null>): string {
  return block === "last-key"
    ? "the ring never empties — mint the replacement first, then revoke"
    : "the last operator key never leaves while service keys remain — mint its operator replacement first"
}

/* Rotate is always safe to offer for an existing key: it is atomic, and the ring's
 * invariants do not bear on replacement. Nothing to shadow. */

export function fmtKeyTime(unix: number): string {
  if (!unix) return "never"
  const d = new Date(unix * 1000)
  return d.toISOString().slice(0, 16).replace("T", " ")
}

/* Names are operator-chosen labels, [A-Za-z0-9._-]{1,64} — the engine refuses anything
 * else, so the page validates before the round trip. */
export function keyNameValid(name: string): boolean {
  return /^[A-Za-z0-9._-]{1,64}$/.test(name)
}
