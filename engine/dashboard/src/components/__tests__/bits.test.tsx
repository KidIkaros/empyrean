import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it } from "vitest"
import { Empty, Kpi, ModelName, PartLegend, StateBadge, StateDot } from "@/components/bits"

describe("dashboard presentation components", () => {
  it("renders KPI values, units and detail text", () => {
    const html = renderToStaticMarkup(<Kpi label="Decode" value="42.5" unit="tok/s" detail="last step" />)
    expect(html).toContain("Decode")
    expect(html).toContain("42.5")
    expect(html).toContain("tok/s")
    expect(html).toContain("last step")
  })

  it("renders model state as text, not colour alone", () => {
    const html = renderToStaticMarkup(<StateBadge state="resident" />)
    expect(html).toContain("Loaded")
    expect(renderToStaticMarkup(<StateDot state="loading" busy />)).toContain('aria-hidden="true"')
  })

  it("follows the naming law and shows the canonical id beside a display name", () => {
    const html = renderToStaticMarkup(<ModelName model={{ id: "qwen38-27b", metadata: { display_name: "Qwen 27B" } }} />)
    expect(html).toContain("Qwen 27B")
    expect(html).toContain("qwen38-27b")
    expect(renderToStaticMarkup(<ModelName model={{ id: "plain" }} />)).not.toContain("plain</span><span")
  })

  it("renders empty states and a labelled part legend", () => {
    expect(renderToStaticMarkup(<Empty>No models</Empty>)).toContain("No models")
    const legend = renderToStaticMarkup(
      <PartLegend parts={[{ key: "vram", label: "VRAM", value: 1, color: "red", text: "2 GiB" }]} />,
    )
    expect(legend).toContain("VRAM")
    expect(legend).toContain("2 GiB")
  })
})
