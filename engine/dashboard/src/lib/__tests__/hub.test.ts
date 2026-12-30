import { afterEach, describe, expect, it, vi } from "vitest"
import {
  DEFAULT_SEARCH,
  convertCommandFor,
  estimateFit,
  installedMatchFor,
  pullCommandFor,
  searchHuggingFace,
  storageTierOf,
  supportsHostKv,
  VRAM_HEADROOM_FLOOR_GIB,
} from "../hub"

describe("storageTierOf", () => {
  it("prefers explicit metadata.storage", () => {
    expect(storageTierOf({ file: "/mnt/usb/foo.rad", metadata: { storage: "nvme" } })).toBe("nvme")
    expect(storageTierOf({ file: "/home/mo/foo.rad", metadata: { storage: "usb" } })).toBe("usb")
  })

  it("infers storage from file paths", () => {
    expect(storageTierOf({ file: "/mnt/usb-ATA/radiance-rad/model.rad" })).toBe("usb")
    expect(storageTierOf({ file: "/home/mo/.local/share/empyrean/fast/lfm3-coder-iq8r.rad" })).toBe("nvme")
  })
})

describe("estimateFit", () => {
  const vram = 15.9 * 1024 ** 3
  const host = 20 * 1024 ** 3

  it("classifies small quantized models as 100% GPU", () => {
    expect(estimateFit("StillDeadcode/minicpm5-2b-iq8r", vram, host).verdict).toBe("gpu")
    expect(estimateFit("google/gemma-4-12b-iq4r", vram, host).verdict).toBe("gpu")
  })

  it("classifies 35B Q6/IQ6 MoE as Hybrid · VRAM + RAM on 16 GiB card", () => {
    const res = estimateFit("gostar77/qwen4-35b-a3b-iq6r-df2", vram, host)
    expect(res.verdict).toBe("hybrid")
    expect(res.label).toBe("Hybrid · VRAM + RAM")
  })

  it("classifies 30B dense Muse Glimmer IQ8 as Stretch · Offload (never Too large)", () => {
    const res = estimateFit("StillDeadcode/muse-glimmer-30b-iq8r-dflash", vram, host)
    expect(res.verdict).toBe("stretch")
    expect(res.label).toBe("Stretch · Offload")
  })

  it("classifies huge MoE as 3-Tier · VRAM + RAM + SSD", () => {
    const res = estimateFit("org/nemochonk-nano-95b-a7b-iq4r", vram, host)
    expect(res.verdict).toBe("three_tier")
    expect(res.label).toBe("3-Tier · VRAM + RAM + SSD")
  })

  it("classifies huge dense BF16 as Stretch · Offload (never Too large)", () => {
    const res = estimateFit("org/model-120b-bf16", vram, host)
    expect(res.verdict).toBe("stretch")
  })
})

describe("supportsHostKv", () => {
  it("detects stream-capable architectures by plugin arch prefix", () => {
    expect(supportsHostKv("qwen4exp")).toBe(true)
    expect(supportsHostKv("qwen4")).toBe(true)
    expect(supportsHostKv("glm5next")).toBe(true)
    expect(supportsHostKv("ernie55")).toBe(true)
    expect(supportsHostKv("hyv4flash")).toBe(true)
    expect(supportsHostKv("raon1mini")).toBe(true)
  })

  it("falls back to family name hints when the arch is unknown", () => {
    expect(supportsHostKv("org/qwen4-35b-a3b-disciplined-iq4r")).toBe(true)
    expect(supportsHostKv("qwen3.8-flash-next")).toBe(true)
    expect(supportsHostKv("org/glm-5.3-moe")).toBe(true)
  })

  it("rejects non-streaming architectures and empty input", () => {
    expect(supportsHostKv("qwen35")).toBe(false)
    expect(supportsHostKv("lfm3")).toBe(false)
    expect(supportsHostKv("dense")).toBe(false)
    expect(supportsHostKv("org/gemma-4-12b")).toBe(false)
    expect(supportsHostKv(null)).toBe(false)
    expect(supportsHostKv("")).toBe(false)
  })
})

describe("CLI command builders", () => {
  it("builds add and convert commands", () => {
    expect(pullCommandFor("org/my-model")).toBe("empyrean add org/my-model")
    expect(convertCommandFor("org/My-Model")).toContain("rad-convert")
  })
})

describe("searchHuggingFace", () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("queries the server-side admin/hf/search proxy instead of huggingface.co directly", async () => {
    vi.stubGlobal("location", { origin: "http://127.0.0.1:8098", href: "http://127.0.0.1:8098/" })
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify([{ id: "StillDeadcode/qwen3.8-27b-iqr-v4", downloads: 120, likes: 5, tags: ["radiance"], isRad: true, isGguf: false }]), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    )
    vi.stubGlobal("fetch", fetchMock)
    const rows = await searchHuggingFace({ ...DEFAULT_SEARCH, query: "qwen 4" })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const calledUrl = String(fetchMock.mock.calls[0][0])
    expect(calledUrl).toContain("admin/hf/search?")
    expect(calledUrl).toMatch(/q=qwen(%20|\+)4/)
    expect(calledUrl).not.toContain("huggingface.co")
    expect(rows[0].id).toBe("StillDeadcode/qwen3.8-27b-iqr-v4")
  })

  it("passes every exploration dimension through to the proxy query string", async () => {
    vi.stubGlobal("location", { origin: "http://127.0.0.1:8098", href: "http://127.0.0.1:8098/" })
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify([]), { status: 200, headers: { "Content-Type": "application/json" } }),
    )
    vi.stubGlobal("fetch", fetchMock)
    await searchHuggingFace({
      query: "vision",
      author: "Qwen",
      pipelineTag: "image-text-to-text",
      filter: "moe",
      sort: "createdAt",
      limit: 48,
    })
    const calledUrl = String(fetchMock.mock.calls[0][0])
    expect(calledUrl).toContain("author=Qwen")
    expect(calledUrl).toContain("pipeline_tag=image-text-to-text")
    expect(calledUrl).toContain("filter=moe")
    expect(calledUrl).toContain("sort=createdAt")
    expect(calledUrl).toContain("limit=48")
  })

  it("an empty query browses all of HF as '*' rather than inventing a default", async () => {
    vi.stubGlobal("location", { origin: "http://127.0.0.1:8098", href: "http://127.0.0.1:8098/" })
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify([]), { status: 200, headers: { "Content-Type": "application/json" } }),
    )
    vi.stubGlobal("fetch", fetchMock)
    await searchHuggingFace({ ...DEFAULT_SEARCH, query: "" })
    expect(String(fetchMock.mock.calls[0][0])).toContain("q=*")
  })
})

describe("installedMatchFor", () => {
  const fleetFiles = [
    "/mnt/usb/radiance-rad/qwen38-27b-iq3r-s-v4.rad",
    "/home/mo/.local/share/empyrean/fast/qwen4-35b-a3b-disciplined-i4r.rad",
  ]

  it("matches a repo whose slug survives in the .rad basename", () => {
    expect(installedMatchFor("StillDeadcode/qwen4-35b-a3b-disciplined-i4r", fleetFiles)).toBe(true)
    expect(installedMatchFor("org/qwen38-27b-iq3r-s-v4", fleetFiles)).toBe(true)
  })

  it("does not match unrelated repos", () => {
    expect(installedMatchFor("meta-llama/Llama-4-Scout", fleetFiles)).toBe(false)
    expect(installedMatchFor("Qwen/Qwen3-14B", fleetFiles)).toBe(false)
  })

  it("handles a missing file list without throwing", () => {
    expect(installedMatchFor("org/model", [])).toBe(false)
    expect(installedMatchFor("org/model", [""])).toBe(false)
  })
})

describe("estimateFit with measured bytes and arch truth", () => {
  const vram = 15.92 * 1024 ** 3
  const host = 20 * 1024 ** 3

  it("a small measured model is All-GPU regardless of what the name implies", () => {
    const fit = estimateFit("org/mystery-model", vram, host, 6 * 1024 ** 3)
    expect(fit.verdict).toBe("gpu")
  })

  it("the isMoe override beats the name heuristic — dense oversize is a stretch, never hybrid", () => {
    const denseFit = estimateFit("org/a70b-thing", vram, host, 20 * 1024 ** 3, { isMoe: false })
    expect(denseFit.verdict).toBe("stretch")
    const moeFit = estimateFit("org/a70b-thing", vram, host, 20 * 1024 ** 3, { isMoe: true })
    expect(moeFit.verdict).toBe("hybrid")
  })

  it("measured oversize MoE beyond vram+host is the 3-tier verdict", () => {
    const fit = estimateFit("org/giant-moe", vram, host, 60 * 1024 ** 3, { isMoe: true })
    expect(fit.verdict).toBe("three_tier")
  })

  it("reserves the auto-tune VRAM headroom floor in the usable-VRAM budget", () => {
    expect(VRAM_HEADROOM_FLOOR_GIB).toBe(1.5)
    // 15.92 GiB card - 2.0 desktop - 1.5 headroom = 12.42 GiB usable.
    // A 13 GiB dense model used to pass (13 <= 13.92) but cannot keep the floor.
    const fit = estimateFit("org/dense-13gb", vram, host, 13 * 1024 ** 3, { isMoe: false })
    expect(fit.verdict).toBe("stretch")
    const fits = estimateFit("org/dense-12gb", vram, host, 12 * 1024 ** 3, { isMoe: false })
    expect(fits.verdict).toBe("gpu")
  })
})
