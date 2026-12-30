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
  keyless_subnets?: string[]
  allow_hosts?: string[]
  hostname?: string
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
  const tsHosts = (f.allow_hosts ?? []).filter((h) => h.endsWith(".ts.net"))
  if (f.reach === "loopback") {
    const out: Endpoint[] = [{ label: "This machine", url: base("127.0.0.1"), note: "loopback only — nothing else on the network can reach the server" }]
    for (const h of tsHosts)
      out.push({ label: "Tailscale HTTPS", url: `https://${h}:8443`, note: "tailnet serve tunnel" })
    return out
  }
  if (f.reach === "interface") {
    return [{ label: "Bound interface", url: base(f.bind_host), note: "answers on this address only — not even loopback" }]
  }
  const out: Endpoint[] = [{ label: "This machine", url: base("127.0.0.1"), note: "wildcard bind answers everywhere" }]
  for (const a of f.lan_addresses) {
    const isTs = a.startsWith("100.")
    out.push({
      label: isTs ? "Tailscale" : "LAN",
      url: base(a),
      note: isTs ? "any device on your tailnet can use this" : "any device on the local network can use this",
    })
  }
  const mdnsHost = f.hostname?.trim().replace(/\.local\.?$/i, "")
  if (mdnsHost && !f.lan_addresses.includes(mdnsHost) && !f.lan_addresses.includes(`${mdnsHost}.local`)) {
    out.push({
      label: "LAN (.local)",
      url: base(`${mdnsHost}.local`),
      note: "mDNS name — survives router DHCP IP changes",
    })
  }
  for (const h of tsHosts)
    out.push({ label: "Tailscale HTTPS", url: `https://${h}:8443`, note: "encrypted tailnet URL (tailscale serve)" })
  return out
}

export interface Posture { tone: "ok" | "warn" | "bad"; headline: string; detail: string }

export function posture(f: AccessFacts): Posture {
  if (f.reach !== "loopback" && !f.keyed) {
    /* Keyless and network-reachable is two different states by scoping: trusted subnets
     * configured means someone deliberately drew the boundary — the adjudicated posture,
     * reported as fact. No subnets at all means every caller on every network is in —
     * the accident this page exists to catch, and it keeps its alarm. */
    if (f.keyless_subnets && f.keyless_subnets.length) {
      return {
        tone: "ok",
        headline: "Keyless, scoped to trusted networks",
        detail: `peers inside ${f.keyless_subnets.join(", ")} count as the local operator — anyone on those networks can use the GPU and drive the fleet. Everything outside them is refused.`,
      }
    }
    return {
      tone: "bad",
      headline: "Open to every network with no scoping at all",
      detail: "no keys, no trusted subnets — literally anyone who can reach this address can use the GPU and drive the fleet. Bind back to loopback, or scope it with server.keyless-subnet.",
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
    { label: "Pair workstation (1-cmd)", cmd: `curl -fsSL ${url}/connect.sh | bash` },
    { label: "Empyrean CLI connect", cmd: `empyrean connect ${url}` },
    { label: "OpenAI base URL", cmd: api },
    { label: "Anthropic base URL", cmd: url },
    { label: "Hermes (omh)", cmd: `hermes chat --provider custom --base-url ${api} --api-key local -m <model-id>` },
    { label: "curl", cmd: `curl ${api}/models${auth}` },
    ...(f.keyed
      ? [
          { label: "client env", cmd: `echo 'RADIANCE_API_KEY=<the minted key>' >> ~/.config/radiance/fleet.env` },
          { label: "key minting", cmd: "one key per client — mint in the Keys panel above; the plaintext shows exactly once" },
        ]
      : []),
  ]
}
