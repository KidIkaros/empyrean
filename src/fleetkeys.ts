/* The /admin/keys client: the fleet's keyring management surface, spoken honestly.
 *
 * Every call resolves to a typed outcome rather than a thrown error or a bare status,
 * because each failure class means something different to the operator:
 * - "unavailable": the server cannot be reached at all (down, wrong port)
 * - "pre-keyring": the binary predates the keyring — the route itself is a 404
 * - "unauthorized": the gate refused — no key, or a key the ring does not hold (401)
 * - "forbidden": the key authenticated but lacks operator scope (403)
 * - "conflict": a keyring invariant refused (409) — the message carries the remedy
 * - "bad-request": the request itself was rejected (400) — invalid name, bad scope
 * - "ok": the parsed payload
 *
 * Keys are bearer material: the plaintext of a mint or rotate is in the response exactly
 * once and cannot be retrieved again — callers treat it as shown-once. */

export type KeyScope = "operator" | "service"

export interface KeyInfo {
  name: string
  scope: KeyScope
  created: number
  last_used: number
}

export type KeysOutcome<T> =
  | { kind: "ok"; value: T }
  | { kind: "unavailable" | "pre-keyring" | "unauthorized" | "forbidden"; message: string }
  | { kind: "conflict" | "bad-request" | "error"; message: string; status: number }

function authHeaders(apiKey: string): Record<string, string> {
  return apiKey ? { Authorization: `Bearer ${apiKey}` } : {}
}

/* The engine's error envelope is {"error":{"message","type"}}; anything else is not
 * a radiance answer and the raw text says more than a parse failure would. */
function errorMessage(body: string, fallback: string): string {
  try {
    const parsed = JSON.parse(body) as { error?: { message?: unknown } }
    if (typeof parsed?.error?.message === "string") return parsed.error.message
  } catch {
    // not json — fall through to the raw body
  }
  const trimmed = body.trim()
  return trimmed ? trimmed.slice(0, 200) : fallback
}

async function call<T>(
  port: number,
  apiKey: string,
  method: string,
  path: string,
  body: string | null,
  parse: (payload: unknown) => T | null,
  timeoutMs = 5000,
): Promise<KeysOutcome<T>> {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  let resp: Response
  try {
    resp = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      signal: ctrl.signal,
      headers: {
        ...authHeaders(apiKey),
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      ...(body ? { body } : {}),
    })
  } catch {
    clearTimeout(timer)
    return { kind: "unavailable", message: `no answer from 127.0.0.1:${port} — is the fleet serving?` }
  }
  clearTimeout(timer)

  const text = await resp.text()
  if (resp.status === 401)
    return { kind: "unauthorized", message: errorMessage(text, "the gate refused: a valid key is required") }
  if (resp.status === 403)
    return { kind: "forbidden", message: errorMessage(text, "operator scope required") }
  if (resp.status === 404 && method === "GET" && path === "/admin/keys")
    return {
      kind: "pre-keyring",
      message:
        "this fleet binary predates the keyring — redeploy the current engine, then keys can be minted here",
    }
  if (resp.status === 409) return { kind: "conflict", status: 409, message: errorMessage(text, "refused by a keyring invariant") }
  if (resp.status === 400) return { kind: "bad-request", status: 400, message: errorMessage(text, "the request was rejected") }
  if (!resp.ok) return { kind: "error", status: resp.status, message: errorMessage(text, `http ${resp.status}`) }

  let payload: unknown
  try {
    payload = JSON.parse(text)
  } catch {
    return { kind: "error", status: resp.status, message: "the answer was not json — is this really a radiance fleet?" }
  }
  const value = parse(payload)
  if (value === null)
    return { kind: "error", status: resp.status, message: "the answer's shape was not the keyring contract" }
  return { kind: "ok", value }
}

function parseKeyInfo(raw: unknown): KeyInfo | null {
  if (typeof raw !== "object" || raw === null) return null
  const o = raw as Record<string, unknown>
  if (typeof o.name !== "string" || typeof o.scope !== "string") return null
  if (o.scope !== "operator" && o.scope !== "service") return null
  return {
    name: o.name,
    scope: o.scope,
    created: typeof o.created === "number" ? o.created : 0,
    last_used: typeof o.last_used === "number" ? o.last_used : 0,
  }
}

export async function listKeys(port: number, apiKey: string): Promise<KeysOutcome<KeyInfo[]>> {
  return call(port, apiKey, "GET", "/admin/keys", null, (payload) => {
    const o = payload as { data?: unknown }
    if (!Array.isArray(o?.data)) return null
    const out: KeyInfo[] = []
    for (const entry of o.data) {
      const info = parseKeyInfo(entry)
      if (!info) return null
      out.push(info)
    }
    return out
  })
}

export interface MintedKey {
  info: KeyInfo
  /* The plaintext — present exactly here, exactly once. Never written anywhere by the server. */
  plaintext: string
}

function parseMinted(payload: unknown): MintedKey | null {
  const o = payload as Record<string, unknown>
  if (typeof o?.key !== "string" || !o.key) return null
  const info = parseKeyInfo(o)
  if (!info) return null
  return { info, plaintext: o.key }
}

export async function mintKey(
  port: number,
  apiKey: string,
  name: string,
  scope: KeyScope,
): Promise<KeysOutcome<MintedKey>> {
  return call(port, apiKey, "POST", "/admin/keys", JSON.stringify({ name, scope }), parseMinted)
}

export async function rotateKey(port: number, apiKey: string, name: string): Promise<KeysOutcome<MintedKey>> {
  return call(
    port,
    apiKey,
    "POST",
    `/admin/keys/${encodeURIComponent(name)}/rotate`,
    "",
    parseMinted,
  )
}

export async function revokeKey(
  port: number,
  apiKey: string,
  name: string,
): Promise<KeysOutcome<{ name: string }>> {
  return call(port, apiKey, "DELETE", `/admin/keys/${encodeURIComponent(name)}`, null, (payload) => {
    const o = payload as Record<string, unknown>
    return typeof o?.name === "string" && o.revoked === true ? { name: o.name } : null
  })
}

/* One line per outcome kind, for the view: honest about what can be done next. */
export function outcomeLine(outcome: KeysOutcome<unknown>): string {
  switch (outcome.kind) {
    case "ok":
      return "ok"
    case "unavailable":
    case "pre-keyring":
      return outcome.message
    case "unauthorized":
      return `${outcome.message} — the keyring is closed to keyless callers; minting needs the operator key or the loopback operator`
    case "forbidden":
      return `${outcome.message} — key management is operator-scope work; a service key cannot do it`
    default:
      return outcome.message
  }
}
