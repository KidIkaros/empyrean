import { describe, expect, it } from "vitest"
import { modelChoicesFor, pickDefaultModel, pickPreferredBaseUrl, readinessPercent, tierBadgeClass, type SetupReport } from "../setup"

describe("setup helpers", () => {
  it("computes readiness percentage accurately", () => {
    expect(
      readinessPercent({
        hardware_ok: true,
        engine_healthy: true,
        models_ready: true,
        ttl_safe: true,
        harness_wired: false,
        telemetry_on: false,
        completed: false,
      }),
    ).toEqual({ done: 4, total: 6, pct: 67 })

    expect(
      readinessPercent({
        hardware_ok: true,
        engine_healthy: true,
        models_ready: true,
        ttl_safe: true,
        harness_wired: true,
        telemetry_on: true,
        completed: true,
      }),
    ).toEqual({ done: 6, total: 6, pct: 100 })
  })

  it("prefers mDNS base_url over raw IP for DHCP resilience", () => {
    const mock = {
      remote_commands: [
        { label: "LAN (Direct IP)", base_url: "http://192.168.1.173:8098/v1", command: "curl ..." },
        { label: "LAN (mDNS, DHCP-proof)", base_url: "http://domain.local:8098/v1", command: "curl ..." },
      ],
    } as unknown as SetupReport
    expect(pickPreferredBaseUrl(mock)).toBe("http://domain.local:8098/v1")
  })

  it("returns distinct badge classes by hardware tier", () => {
    expect(tierBadgeClass("sweet-spot")).toContain("primary")
    expect(tierBadgeClass("enthusiast")).toContain("ok")
    expect(tierBadgeClass("entry")).toContain("warn")
  })

  it("model choices come from installed models only — no role aliases", () => {
    const ids = modelChoicesFor([
      { id: "qwen-a" },
      { id: "qwen-a" },
      { id: "gemma-b" },
    ])
    expect(ids).toEqual(["qwen-a", "gemma-b"])
    expect(ids).not.toContain("active")
    expect(ids).not.toContain("flagship")
    expect(ids).not.toContain("fast")
  })

  it("default model keeps the operator pick when served, else the first installed model", () => {
    const report = {
      installed_models: [{ id: "qwen-a" }, { id: "gemma-b" }],
    } as unknown as SetupReport
    expect(pickDefaultModel(report, "gemma-b")).toBe("gemma-b")
    expect(pickDefaultModel(report, "active")).toBe("qwen-a")
    expect(pickDefaultModel(report, "")).toBe("qwen-a")
    expect(pickDefaultModel({ installed_models: [] } as unknown as SetupReport, "active")).toBe("")
    expect(pickDefaultModel(null, "active")).toBe("")
  })
})
