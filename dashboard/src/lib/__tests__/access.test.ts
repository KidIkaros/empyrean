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
  it("network reach without a key is bad, and says so in plain words", () => {
    const p = posture({ ...base, reach: "network", wildcard: true, lan_addresses: ["192.168.1.40"] })
    expect(p.tone).toBe("bad")
    expect(p.headline).toMatch(/no api key/i)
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

  it("the openai url carries /v1, the anthropic one does not", () => {
    const ss = snippets("http://192.168.1.40:8098", base)
    expect(ss.find((s) => s.label === "OpenAI base URL")!.cmd).toBe("http://192.168.1.40:8098/v1")
    expect(ss.find((s) => s.label === "Anthropic base URL")!.cmd).toBe("http://192.168.1.40:8098")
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
