import { defineCatalog, defineSchema } from "@json-render/core"
import { z } from "zod"

export const tuiSchema = defineSchema(
  (s) => ({
    spec: s.object({
      root: s.string(),
      elements: s.record(
        s.object({
          type: s.ref("catalog.components"),
          props: s.propsOf("catalog.components"),
          children: s.array(s.string()),
          visible: s.any(),
        }),
      ),
    }),
    catalog: s.object({
      components: s.map({
        props: s.zod(),
        slots: s.array(s.string()),
        description: s.string(),
      }),
      actions: s.map({
        params: s.zod(),
        description: s.string(),
      }),
    }),
  }),
  {
    defaultRules: [
      "Output flat RFC 6902 JSONL patch lines inside a ```spec block when rendering UI, keeping prose concise.",
      "Every container element uses children: [...] referencing keys under /elements/<key>.",
      "Prefer Panel, MetricCard, MeterBar, KeyValueList, TableView, AlertBanner, CodeBlock, and ActionButton.",
    ],
  },
)

export const tuiCatalog = defineCatalog(tuiSchema, {
  components: {
    Stack: {
      slots: ["default"],
      description: "Vertical or horizontal layout stack containing child element IDs",
      props: z.object({
        direction: z.enum(["vertical", "horizontal"]).optional(),
        gap: z.number().optional(),
      }),
    },
    Panel: {
      slots: ["default"],
      description: "Bordered container box with an optional title and accent tone",
      props: z.object({
        title: z.string().optional(),
        tone: z.enum(["default", "primary", "success", "warning", "error"]).optional(),
      }),
    },
    MetricCard: {
      description: "Compact KPI readout showing label, primary value, and optional subtitle/tone",
      props: z.object({
        label: z.string(),
        value: z.string(),
        subtitle: z.string().optional(),
        tone: z.enum(["default", "primary", "success", "warning", "error"]).optional(),
      }),
    },
    MeterBar: {
      description: "Horizontal progress/VRAM meter bar for ratio in [0, 1]",
      props: z.object({
        label: z.string(),
        value: z.number(),
        max: z.number().optional(),
        unit: z.string().optional(),
        tone: z.enum(["primary", "success", "warning", "error"]).optional(),
      }),
    },
    Sparkline: {
      description: "Mini bar chart of recent numeric telemetry samples",
      props: z.object({
        label: z.string(),
        values: z.array(z.number()),
        unit: z.string().optional(),
      }),
    },
    StatusBadge: {
      description: "Single-line colored status pill",
      props: z.object({
        label: z.string(),
        status: z.enum(["ok", "warn", "error", "info"]),
      }),
    },
    KeyValueList: {
      description: "Two-column key/value summary list",
      props: z.object({
        items: z.array(
          z.object({
            key: z.string(),
            value: z.string(),
          }),
        ),
      }),
    },
    TableView: {
      description: "Compact structured table with column headers and rows",
      props: z.object({
        columns: z.array(z.string()),
        rows: z.array(z.array(z.string())),
      }),
    },
    CodeBlock: {
      description: "Monospace command or snippet box",
      props: z.object({
        title: z.string().optional(),
        code: z.string(),
      }),
    },
    AlertBanner: {
      description: "Callout banner for warnings, tips, or hardware notes",
      props: z.object({
        title: z.string(),
        message: z.string(),
        severity: z.enum(["info", "success", "warning", "error"]).optional(),
      }),
    },
    ActionButton: {
      description: "Interactive terminal button that dispatches a catalog action",
      props: z.object({
        label: z.string(),
        action: z.string(),
        params: z.record(z.string(), z.unknown()).optional(),
        tone: z.enum(["primary", "secondary", "danger"]).optional(),
      }),
    },
  },
  actions: {
    start_preset: {
      description: "Start a Radiance preset or .rad container on the configured host/port",
      params: z.object({ preset: z.string() }),
    },
    stop_server: {
      description: "Stop the active Radiance server and free RX 9060 XT VRAM",
      params: z.object({ force: z.boolean().optional() }),
    },
    switch_tab: {
      description: "Navigate the TUI to another screen: launch, chat, convert, network, logs",
      params: z.object({ tab: z.enum(["launch", "chat", "convert", "network", "logs"]) }),
    },
    prefill_convert: {
      description: "Jump to the Convert wizard prefilled for a source model",
      params: z.object({ query: z.string().optional() }),
    },
    apply_network_mode: {
      description: "Set API bind mode (localhost, tailnet, lan)",
      params: z.object({ mode: z.enum(["localhost", "tailnet", "lan"]) }),
    },
    run_health_check: {
      description: "Refresh live GPU VRAM, Radiance /v1/models, and Tailscale status",
      params: z.object({}),
    },
  },
})

export type TuiSpec = typeof tuiCatalog._specType

export function buildGenUiSystemPrompt(liveSummary: string): string {
  return [
    tuiCatalog.prompt({
      system:
        "You are the Radiance RX 9060 XT Copilot inside radtui. Help the user launch models, convert checkpoints, and connect workstations cleanly without memorizing CLI commands.",
      customRules: [
        "When suggesting a concrete workflow, status summary, or workstation setup, include a concise ```spec JSONL block using ONLY the declared components and actions.",
        "Available presets: qwen38 (recommended 64K daily driver), gemma4 (fastest dense + vision), qwen4-df2 (35B MoE + DFlash2), qwen4 (35B MoE + MTP).",
        "Keep ActionButton labels short (<= 24 chars).",
      ],
    }),
    "",
    "Live workstation context:",
    liveSummary,
  ].join("\n")
}
