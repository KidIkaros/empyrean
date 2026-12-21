import { describe, expect, it } from "vitest"
import { convertCommandFor, estimateFit, pullCommandFor, storageTierOf } from "../hub"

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

describe("CLI command builders", () => {
  it("builds add and convert commands", () => {
    expect(pullCommandFor("org/my-model")).toBe("empyrean add org/my-model")
    expect(convertCommandFor("org/My-Model")).toContain("rad-convert")
  })
})
