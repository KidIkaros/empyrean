import { describe, expect, it } from "vitest"
import { endpoints, posture, snippets, type AccessFacts } from "../access"

const base: AccessFacts = {
  bind_host: "127.0.0.1", port: 8098, keyed: false,
  keyless_remote_access: false, loopback_keyless: false,
  wildcard: false, lan_addresses: [], reach: "loopback",
}

describe("endpoints", () => {
  it("loopback bind answers on loopback alone", () => {
    const eps = endpoints(base)
    expect(eps).toHaveLength(1)
    expect(eps[0].url).toBe("http://127.0.0.1:8098")
    expect(eps[0].note).toMatch(/loopback/)
  })

  it("interface bind answers on the bound address — never loopback", () => {
    const eps = endpoints({ ...base, bind_host: "192.168.1.40", reach: "interface" })
    expect(eps).toHaveLength(1)
    expect(eps[0].url).toBe("http://192.168.1.40:8098")
    expect(eps[0].url).not.toContain("127.0.0.1")
  })

  it("wildcard bind answers on loopback plus every lan address", () => {
    const eps = endpoints({ ...base, bind_host: "0.0.0.0", wildcard: true, reach: "network", lan_addresses: ["192.168.1.40", "10.0.0.2"] })
    expect(eps.map((e) => e.url)).toEqual([
      "http://127.0.0.1:8098",
      "http://192.168.1.40:8098",
      "http://10.0.0.2:8098",
    ])
  })

  it("brackets v6 addresses in urls", () => {
    const eps = endpoints({ ...base, bind_host: "fe80::1", reach: "interface" })
    expect(eps[0].url).toBe("http://[fe80::1]:8098")
  })
})

describe("posture", () => {
  it("network reach keyless with NO trusted subnets is bad — the unscoped accident", () => {
    const p = posture({ ...base, reach: "network", wildcard: true, lan_addresses: ["192.168.1.40"] })
    expect(p.tone).toBe("bad")
    expect(p.headline).toMatch(/no scoping/i)
  })

  it("network reach keyless with trusted subnets is the adjudicated posture, reported as fact", () => {
    const p = posture({ ...base, reach: "network", wildcard: true, lan_addresses: ["192.168.1.40"], keyless_subnets: ["192.168.1.0/24", "100.64.0.0/10"] })
    expect(p.tone).toBe("ok")
    expect(p.headline).toMatch(/scoped/i)
    expect(p.detail).toContain("192.168.1.0/24")
    expect(p.detail).toContain("100.64.0.0/10")
  })

  it("network reach with a key is ok", () => {
    const p = posture({ ...base, reach: "network", keyed: true })
    expect(p.tone).toBe("ok")
  })

  it("keyless-remote-access on loopback is a warning — the documented exception", () => {
    const p = posture({ ...base, keyless_remote_access: true })
    expect(p.tone).toBe("warn")
    expect(p.headline).toMatch(/read-only/i)
  })

  it("loopback reach is the safe baseline whatever the key posture", () => {
    /* Keys guard network exposure; on a loopback bind the socket is the boundary and keyless
     * is the engine's own default — nothing here is a warning. */
    expect(posture(base).tone).toBe("ok")
    expect(posture({ ...base, keyed: true }).tone).toBe("ok")
  })
})

describe("snippets", () => {
  it("the curl snippet carries the env var when keyed, no auth header when open", () => {
    const keyed = snippets("http://127.0.0.1:8098", { ...base, keyed: true })
    expect(keyed.find((s) => s.label === "curl")!.cmd).toContain("Bearer $RADIANCE_API_KEY")
    expect(keyed.some((s) => s.label === "API key")).toBe(false)  /* plaintext never embedded — keyring world */
    expect(keyed.some((s) => s.label === "client env")).toBe(true)
    expect(keyed.some((s) => s.cmd.includes("$RADIANCE_API_KEY"))).toBe(true)  /* the env-var shape is the teaching */
    expect(keyed.some((s) => s.cmd.includes("rad-secret"))).toBe(false)  /* no material leaks into snippets, ever */
    const open = snippets("http://127.0.0.1:8098", base)
    expect(open.find((s) => s.label === "curl")!.cmd).not.toContain("Bearer")
    expect(open.some((s) => s.label === "client env")).toBe(false)  /* keyless deployments have no key shape to teach */
  })

  it("the openai url carries /v1, the anthropic one does not, and hermes uses a canonical-id placeholder", () => {
    const ss = snippets("http://192.168.1.40:8098", base)
    expect(ss.find((s) => s.label === "Pair workstation (1-cmd)")!.cmd).toBe("curl -fsSL http://192.168.1.40:8098/connect.sh | bash")
    expect(ss.find((s) => s.label === "Empyrean CLI connect")!.cmd).toBe("empyrean connect http://192.168.1.40:8098")
    expect(ss.find((s) => s.label === "OpenAI base URL")!.cmd).toBe("http://192.168.1.40:8098/v1")
    expect(ss.find((s) => s.label === "Anthropic base URL")!.cmd).toBe("http://192.168.1.40:8098")
    expect(ss.find((s) => s.label === "Hermes (omh)")!.cmd).toContain("http://192.168.1.40:8098/v1")
    expect(ss.find((s) => s.label === "Hermes (omh)")!.cmd).toContain("-m <model-id>")
  })

  it("no client snippet tells the operator to use the removed active alias", () => {
    const ss = snippets("http://192.168.1.40:8098", base)
    expect(ss.some((s) => /\bactive\b/.test(s.cmd))).toBe(false)
  })

  it("adds mDNS .local endpoint when hostname is present on network reach", () => {
    const eps = endpoints({
      ...base,
      bind_host: "0.0.0.0",
      wildcard: true,
      reach: "network",
      lan_addresses: ["192.168.1.40"],
      hostname: "domain",
    })
    const mdns = eps.find((e) => e.label === "LAN (.local)")
    expect(mdns).toBeTruthy()
    expect(mdns!.url).toBe("http://domain.local:8098")
    expect(mdns!.note).toMatch(/DHCP/i)
  })

  it("surfaces tailscale HTTPS endpoint when allow_hosts contains a .ts.net host", () => {
    const eps = endpoints({
      ...base,
      bind_host: "0.0.0.0",
      wildcard: true,
      reach: "network",
      lan_addresses: ["192.168.1.40", "100.85.70.58"],
      allow_hosts: ["domain.tail486f2c.ts.net", "domain"],
    })
    expect(eps.some((e) => e.url === "https://domain.tail486f2c.ts.net:8443")).toBe(true)
    expect(eps.find((e) => e.url === "http://100.85.70.58:8098")?.label).toBe("Tailscale")
  })
})

describe("posture loopback-keyless honesty", () => {
  it("keyed loopback with loopback-keyless never claims callers authenticate", () => {
    const p = posture({ ...base, keyed: true, loopback_keyless: true })
    expect(p.detail).not.toMatch(/still authenticate/)
    expect(p.detail).toMatch(/loopback-keyless/)
  })

  it("keyed loopback without the exemption keeps the strictest reading", () => {
    const p = posture({ ...base, keyed: true, loopback_keyless: false })
    expect(p.detail).toMatch(/still authenticate/)
  })
})
