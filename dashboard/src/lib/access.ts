/* What the access view makes of the engine's facts. The engine answers WHAT IS (bind host,
 * key posture, interface addresses); everything here is derivation — which URLs answer, what
 * to paste into a client, and whether the posture is safe — kept pure so the tests pin it. */

export interface AccessFacts {
  bind_host: string
  port: number
  keyed: boolean
  keyless_remote_access: boolean
  loopback_keyless: boolean
  wildcard: boolean
  lan_addresses: string[]
  reach: "loopback" | "network" | "interface"
  /* the key itself is never in these facts — the engine stopped serving it when the keyring
   * landed: the caller's key and the configured key are different material now, and snippets
   * teach per-client minting instead of one shared plaintext. */
}

export interface Endpoint { label: string; url: string; note: string }

/* The URLs that actually answer, best first. A wildcard bind answers on loopback AND every
 * interface; a specific-interface bind answers there ONLY — never on loopback — and a loopback
 * bind nowhere else. v6 binds are bracketed per RFC 3986. */
const hostOf = (h: string) => (h.includes(":") ? `[${h}]` : h)

export function endpoints(f: AccessFacts): Endpoint[] {
  const base = (h: string) => `http://${hostOf(h)}:${f.port}`
  if (f.reach === "loopback") {
    return [{ label: "This machine", url: base("127.0.0.1"), note: "loopback only — nothing else on the network can reach the server" }]
  }
  if (f.reach === "interface") {
    return [{ label: "Bound interface", url: base(f.bind_host), note: "answers on this address only — not even loopback" }]
  }
  const out: Endpoint[] = [{ label: "This machine", url: base("127.0.0.1"), note: "wildcard bind answers everywhere" }]
  for (const a of f.lan_addresses)
    out.push({ label: "LAN", url: base(a), note: "any device on the network can use this" })
  return out
}

export interface Posture { tone: "ok" | "warn" | "bad"; headline: string; detail: string }

export function posture(f: AccessFacts): Posture {
  if (f.reach !== "loopback" && !f.keyed) {
    return {
      tone: "bad",
      headline: "Open to the network with no API key",
      detail: "anyone who can reach this address can use the GPU — and read everything the keyless operator routes answer. Set server.api-key, or bind back to loopback.",
    }
  }
  if (f.reach !== "loopback" && f.keyed) {
    return {
      tone: "ok",
      headline: "Reachable, key required",
      detail: f.loopback_keyless
        ? "the network needs the key; this machine's loopback answers without it (loopback-keyless is on)"
        : "every caller needs the key, on the network and on this machine alike",
    }
  }
  /* loopback reach */
  if (f.keyless_remote_access) {
    return {
      tone: "warn",
      headline: "Loopback server, but the dashboard answers the network read-only",
      detail: "keyless-remote-access is on: status pages read from other devices, though nothing can be driven. That is the documented exception — be sure it is still wanted.",
    }
  }
  return {
    tone: "ok",
    headline: "This machine only",
    detail: f.keyed
      ? f.loopback_keyless
        ? "loopback answers without the key (loopback-keyless is on) — the key matters only if the bind ever widens"
        : "loopback callers still authenticate — the strictest posture the engine has"
      : "loopback answers the local operator keyless — fine for one trusted box, worthless the moment the bind widens",
  }
}

export interface Snippet { label: string; cmd: string }

/* Copy-paste client setup, one set per endpoint the caller names. Keyed deployments carry
 * the key as the environment variable every radiance consumer already resolves — pasteable
 * as-is where it is set, and teaching the right shape where it is not. The keyring world is
 * one key per client, minted in the panel above; the plaintext is never embedded here. */
export function snippets(url: string, f: AccessFacts): Snippet[] {
  const api = url + "/v1"
  const auth = f.keyed ? ` -H "Authorization: Bearer $RADIANCE_API_KEY"` : ""
  return [
    { label: "curl", cmd: `curl ${api}/models${auth}` },
    { label: "OpenAI base URL", cmd: api },
    { label: "Anthropic base URL", cmd: url },
    ...(f.keyed
      ? [
          { label: "client env", cmd: `echo 'RADIANCE_API_KEY=<the minted key>' >> ~/.config/radiance/fleet.env` },
          { label: "key minting", cmd: "one key per client — mint in the Keys panel above; the plaintext shows exactly once" },
        ]
      : []),
  ]
}
