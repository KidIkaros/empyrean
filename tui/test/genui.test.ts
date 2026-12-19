import { strict as assert } from "node:assert"
import test from "node:test"
import { createStateStore, validateSpec } from "@json-render/core"
import { createTestApp } from "tui"
import { buildGenUiSystemPrompt, tuiCatalog } from "../src/genui/catalog.ts"
import { createGenUiStreamState, renderGenUiSpec, renderJsonRenderTuiSpec } from "../src/genui/renderer.ts"

test("json-render catalog generates valid system prompt and action schemas", () => {
  const prompt = buildGenUiSystemPrompt("Model: qwen3.8-27b-iq3r-s-v4\nVRAM: 13.5 GiB / 15.9 GiB")
  assert.ok(prompt.includes("Panel"))
  assert.ok(prompt.includes("MeterBar"))
  assert.ok(prompt.includes("ActionButton"))
  assert.ok(prompt.includes("start_preset"))
  assert.ok(prompt.includes("qwen38"))
})

test("createGenUiStreamState separates prose and RFC6902 patches and renders in createTestApp", () => {
  const stream = createGenUiStreamState({ vram: 13.46 })
  const chunks = [
    "Here is your recommended RX 9060 XT card:\n",
    "```spec\n",
    '{"op":"add","path":"/root","value":"main"}\n',
    '{"op":"add","path":"/elements/main","value":{"type":"Panel","props":{"title":"RX 9060 XT Status","tone":"primary"},"children":["k1","m1","s1","b1","kv1","t1","c1","a1","btn1"]}}\n',
    '{"op":"add","path":"/elements/k1","value":{"type":"MetricCard","props":{"label":"Decode","value":"94 tok/s","subtitle":"64K context","tone":"success"},"children":[]}}\n',
    '{"op":"add","path":"/elements/m1","value":{"type":"MeterBar","props":{"label":"VRAM","value":13.46,"max":15.92,"unit":" GiB","tone":"primary"},"children":[]}}\n',
    '{"op":"add","path":"/elements/s1","value":{"type":"Sparkline","props":{"label":"History","values":[60,74,82,91],"unit":"tok/s"},"children":[]}}\n',
    '{"op":"add","path":"/elements/b1","value":{"type":"StatusBadge","props":{"label":"Tailscale OK","status":"ok"},"children":[]}}\n',
    '{"op":"add","path":"/elements/kv1","value":{"type":"KeyValueList","props":{"items":[{"key":"Model","value":"qwen3.8-27b"}]},"children":[]}}\n',
    '{"op":"add","path":"/elements/t1","value":{"type":"TableView","props":{"columns":["Model","Score"],"rows":[["qwen38","3/3"]]},"children":[]}}\n',
    '{"op":"add","path":"/elements/c1","value":{"type":"CodeBlock","props":{"title":"Cmd","code":"empyrean-tui --check"},"children":[]}}\n',
    '{"op":"add","path":"/elements/a1","value":{"type":"AlertBanner","props":{"title":"Tip","message":"All resident in VRAM","severity":"info"},"children":[]}}\n',
    '{"op":"add","path":"/elements/btn1","value":{"type":"ActionButton","props":{"label":"Launch Qwen3.8","action":"start_preset","params":{"preset":"qwen38"}},"children":[]}}\n',
    "```\n",
    "Ready to launch.",
  ]
  for (const c of chunks) stream.parser.push(c)
  stream.parser.flush()

  assert.equal(stream.hasSpec, true)
  assert.equal(stream.patchCount, 11)
  assert.ok(stream.prose.includes("Here is your recommended RX 9060 XT card:"))
  assert.ok(stream.prose.includes("Ready to launch."))

  const val = validateSpec(stream.spec)
  assert.equal(val.valid, true, `Spec issues: ${JSON.stringify(val.issues)}`)

  let capturedActions = 0
  const app = createTestApp({
    columns: 90,
    rows: 36,
    view: (frame) => {
      const store = createStateStore(stream.spec.state ?? {})
      const res = renderGenUiSpec({
        spec: stream.spec,
        store,
        frame,
        rect: frame.rect,
        focusedButtonIndex: 0,
      })
      capturedActions = res.actions.length
    },
  })
  app.settle()
  const lines = app.screen().join("\n")
  assert.equal(capturedActions, 1)
  assert.ok(lines.includes("RX 9060 XT Status"))
  assert.ok(lines.includes("94 tok/s"))
  assert.ok(lines.includes("Tailscale OK"))
  assert.ok(lines.includes("Launch Qwen3.8"))
})

test("renderJsonRenderTuiSpec renders @json-render/tui Stack + Text + Meter + Sparkline on tui@0.5.2", () => {
  const spec = {
    root: "gpu",
    elements: {
      gpu: {
        type: "Stack",
        props: { direction: "vertical", gap: 0 },
        children: ["t", "m", "s"],
      },
      t: {
        type: "Text",
        props: { content: "VRAM 13.5/15.9 GB · GPU 72%", tone: "primary" },
      },
      m: {
        type: "Meter",
        props: { value: 0.85, label: "VRAM" },
      },
      s: {
        type: "Sparkline",
        props: { values: [50, 62, 74, 81], label: "Decode tok/s" },
      },
    },
  }
  const app = createTestApp({
    columns: 60,
    rows: 10,
    view: (frame) => {
      renderJsonRenderTuiSpec(frame, frame.rect, spec)
    },
  })
  app.settle()
  const out = app.screen().join("\n")
  assert.ok(out.includes("VRAM 13.5/15.9 GB"), `Expected telemetry text in:\n${out}`)
})
