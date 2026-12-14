import { type ChildProcess } from "node:child_process"
import { basename, join } from "node:path"
import { createStateStore, type Spec } from "@json-render/core"
import { drawBox, type Frame, Input, Listbox, type Rect, ScrollArea, split, text, truncate } from "tui"
import { PATHS } from "../config.ts"
import { renderGenUiSpec } from "../genui/renderer.ts"
import {
  buildConvertArgs,
  type ConvertSource,
  filterMatchingRecipes,
  type RecipeItem,
  runRadConvert,
} from "../system.ts"

export interface ConvertState {
  step: 1 | 2 | 3
  sources: ConvertSource[]
  recipes: RecipeItem[]
  filterQuery: string
  filterActive: boolean
  showAllRecipes: boolean
  selectedSourceId: string
  selectedRecipeName: string
  ctxOptions: number[]
  ctxIndex: number
  outputPath: string
  outputEdited: boolean
  editingOutput: boolean
  running: boolean
  child: ChildProcess | null
  logLines: string[]
  statusLine: string
}

export function createInitialConvertState(sources: ConvertSource[], recipes: RecipeItem[]): ConvertState {
  const first = sources[0]
  const suggestedRecipe = first?.suggestedRecipe || "(pack-as-is)"
  const outName = first
    ? `${first.name.replace(/\.gguf$/i, "").toLowerCase().replace(/[^a-z0-9._-]+/g, "-")}.rad`
    : "model.rad"
  return {
    step: 1,
    sources,
    recipes,
    filterQuery: "",
    filterActive: false,
    showAllRecipes: false,
    selectedSourceId: first?.id ?? "",
    selectedRecipeName: suggestedRecipe,
    ctxOptions: [65536, 32768, 16384, 4096],
    ctxIndex: 0,
    outputPath: join(PATHS.defaultRadOutDir, outName),
    outputEdited: false,
    editingOutput: false,
    running: false,
    child: null,
    logLines: [],
    statusLine: "Ready",
  }
}

export function syncSelectedConvertSource(st: ConvertState, sourceId: string): void {
  st.selectedSourceId = sourceId
  const src = st.sources.find((s) => s.id === sourceId)
  if (!src) return
  if (src.suggestedRecipe && st.recipes.some((r) => r.name === src.suggestedRecipe)) {
    st.selectedRecipeName = src.suggestedRecipe
  } else {
    st.selectedRecipeName = "(pack-as-is)"
  }
  if (!st.outputEdited) {
    const clean = basename(src.path).replace(/\.gguf$/i, "").toLowerCase().replace(/[^a-z0-9._-]+/g, "-")
    st.outputPath = join(PATHS.defaultRadOutDir, `${clean}.rad`)
  }
}

export function startConversion(st: ConvertState, onRedraw: () => void): void {
  if (st.running) return
  const src = st.sources.find((s) => s.id === st.selectedSourceId)
  if (!src) {
    st.statusLine = "Choose a model first."
    return
  }
  const recipe = st.recipes.find((r) => r.name === st.selectedRecipeName)
  const maxCtx = st.ctxOptions[st.ctxIndex] ?? 65536
  st.running = true
  st.statusLine = `Converting ${src.name}...`
  st.logLines = [
    `Starting conversion for ${src.name}...`,
    `Output file: ${st.outputPath}`,
  ]
  onRedraw()

  st.child = runRadConvert(
    {
      sourcePath: src.path,
      outputPath: st.outputPath,
      recipePath: recipe?.path ?? "",
      maxCtx,
    },
    (line) => {
      st.logLines.push(line)
      if (st.logLines.length > 300) st.logLines.shift()
      onRedraw()
    },
    (rc) => {
      st.running = false
      st.child = null
      st.statusLine = rc === 0 ? `Finished! Ready to serve: ${basename(st.outputPath)}` : `Conversion stopped (exit ${rc})`
      st.logLines.push(st.statusLine)
      onRedraw()
    },
  )
}

export function renderConvertView(
  frame: Frame,
  rect: Rect,
  st: ConvertState,
  onSelectSource: (id: string) => void,
  onSelectRecipe: (name: string) => void,
  onRedraw: () => void,
): void {
  const [stepHeaderRect, contentRect] = split(rect, "rows", [2, -1])
  if (!stepHeaderRect || !contentRect) return

  const stepTitles: Record<1 | 2 | 3, string> = {
    1: "Step 1 of 3 · Choose a Downloaded Model",
    2: "Step 2 of 3 · Choose Format / Quality Recipe",
    3: "Step 3 of 3 · Review & Convert to .rad",
  }
  text(frame, stepHeaderRect.x + 1, stepHeaderRect.y, stepTitles[st.step], { ...frame.theme.primary, bold: true })
  text(
    frame,
    stepHeaderRect.x + 1,
    stepHeaderRect.y + 1,
    "─".repeat(Math.max(1, stepHeaderRect.columns - 2)),
    frame.theme.muted,
  )

  if (st.step === 1) {
    const q = st.filterQuery.trim().toLowerCase()
    const filtered = q ? st.sources.filter((s) => s.name.toLowerCase().includes(q) || s.kind.includes(q)) : st.sources
    if (filtered.length > 0 && !filtered.some((s) => s.id === st.selectedSourceId)) {
      syncSelectedConvertSource(st, filtered[0]!.id)
    }

    const [filterRow, listRect, noteRect] = split(contentRect, "rows", [st.filterActive ? 2 : 1, -1, 3])
    if (filterRow) {
      if (st.filterActive) {
        text(frame, filterRow.x + 1, filterRow.y, "Search:", frame.theme.primary)
        Input.Root(
          frame,
          {
            id: "convert-filter",
            label: "Filter models",
            value: st.filterQuery,
            placeholder: "type model name (e.g. qwen4, gemma, spark)...",
            onValueChange: (val) => (st.filterQuery = val),
            onSubmit: () => (st.filterActive = false),
          },
          (root) => Input.Field(root, { x: filterRow.x + 9, y: filterRow.y, columns: Math.max(10, filterRow.columns - 10), rows: 1 }),
        )
      } else {
        const filterHint = st.filterQuery
          ? `Showing ${filtered.length} matching "${st.filterQuery}"  ([/] edit filter)`
          : `Found ${st.sources.length} models across your drives  ([/] search by name)`
        text(frame, filterRow.x + 1, filterRow.y, truncate(filterHint, filterRow.columns - 2), frame.theme.muted)
      }
    }

    if (listRect) {
      const inner = drawBox(frame.cells, listRect, {
        border: "rounded",
        style: frame.styles.style(frame.theme.border),
      })
      if (filtered.length === 0) {
        text(
          frame,
          inner.x + 1,
          inner.y,
          st.sources.length === 0
            ? "No Hugging Face folders or .gguf files found (check if your USB/ark drives are mounted)."
            : `No models match "${st.filterQuery}". Press [/] to change search.`,
          frame.theme.warning,
        )
      } else {
        Listbox.Root(
          frame,
          {
            id: "convert-step1-list",
            label: "Downloaded Models",
            items: filtered.map((s) => {
              const kindLabel = s.kind === "hf" ? "HF   " : "GGUF "
              const gb = `${(s.sizeBytes / 1024 ** 3).toFixed(1)} GB`
              return { value: s.id, label: `${kindLabel} ${s.name}  (${gb})` }
            }),
            highlighted: st.selectedSourceId,
            value: st.selectedSourceId,
            activation: "manual",
            onHighlight: onSelectSource,
            onValueChange: (val) => {
              onSelectSource(val)
              st.step = 2
            },
          },
          (root) => Listbox.Content(root, { ...inner, x: inner.x + 1, columns: Math.max(1, inner.columns - 2) }),
        )
      }
    }

    if (noteRect) {
      const src = st.sources.find((s) => s.id === st.selectedSourceId)
      if (src) {
        text(frame, noteRect.x + 1, noteRect.y, truncate(`Note: ${src.compatNote}`, noteRect.columns - 2), src.kind === "gguf" ? frame.theme.warning : frame.theme.info)
        text(frame, noteRect.x + 1, noteRect.y + 1, "Press Enter to continue to Step 2.", frame.theme.primary)
      }
    }
    return
  }

  if (st.step === 2) {
    const src = st.sources.find((s) => s.id === st.selectedSourceId)
    const choices = st.showAllRecipes ? st.recipes : filterMatchingRecipes(src, st.recipes)
    if (choices.length > 0 && !choices.some((r) => r.name === st.selectedRecipeName)) {
      onSelectRecipe(choices[0]!.name)
    }

    const [bannerRect, listRect, noteRect] = split(contentRect, "rows", [2, -1, 3])
    if (bannerRect) {
      text(frame, bannerRect.x + 1, bannerRect.y, truncate(`Selected model: ${src?.name ?? "(none)"}`, bannerRect.columns - 2), frame.theme.selected)
      text(
        frame,
        bannerRect.x + 1,
        bannerRect.y + 1,
        st.showAllRecipes
          ? `Showing all ${st.recipes.length} recipes ([a] show matching only)`
          : `Showing ${choices.length} recommended recipes for this model ([a] show all ${st.recipes.length})`,
        frame.theme.muted,
      )
    }

    if (listRect) {
      const inner = drawBox(frame.cells, listRect, {
        border: "rounded",
        style: frame.styles.style(frame.theme.border),
      })
      Listbox.Root(
        frame,
        {
          id: "convert-step2-list",
          label: "Recipes",
          items: choices.map((r) => ({
            value: r.name,
            label:
              r.name === src?.suggestedRecipe && r.name !== "(pack-as-is)"
                ? `${r.name}  (★ Recommended)`
                : r.name,
          })),
          highlighted: st.selectedRecipeName,
          value: st.selectedRecipeName,
          activation: "manual",
          onHighlight: onSelectRecipe,
          onValueChange: (val) => {
            onSelectRecipe(val)
            st.step = 3
          },
        },
        (root) => Listbox.Content(root, { ...inner, x: inner.x + 1, columns: Math.max(1, inner.columns - 2) }),
      )
    }

    if (noteRect) {
      const rec = choices.find((r) => r.name === st.selectedRecipeName)
      text(frame, noteRect.x + 1, noteRect.y, truncate(rec?.summary ?? "", noteRect.columns - 2), frame.theme.info)
      text(frame, noteRect.x + 1, noteRect.y + 1, "Press Enter to review & convert (or Esc to pick another model).", frame.theme.primary)
    }
    return
  }

  // Step 3: Review & Convert (or live progress)
  const src = st.sources.find((s) => s.id === st.selectedSourceId)
  const recipe = st.recipes.find((r) => r.name === st.selectedRecipeName)
  const maxCtx = st.ctxOptions[st.ctxIndex] ?? 65536
  const args = buildConvertArgs({
    sourcePath: src?.path ?? "",
    outputPath: st.outputPath,
    recipePath: recipe?.path ?? "",
    maxCtx,
  })

  const showLog = st.running || st.logLines.length > 0
  const [summaryRect, editRect, logRect] = split(contentRect, "rows", [showLog ? 9 : 12, st.editingOutput ? 2 : 1, -1], 1)

  if (summaryRect) {
    const spec: Spec = {
      root: "conv-review",
      elements: {
        "conv-review": {
          type: "Panel",
          props: {
            title: st.running ? "Converting..." : "Ready to Convert",
            tone: st.running ? "warning" : st.statusLine.startsWith("Finished") ? "success" : "primary",
          },
          children: ["conv-kv", "conv-hint"],
        },
        "conv-kv": {
          type: "KeyValueList",
          props: {
            items: [
              { key: "Source Model", value: src?.name ?? "(none)" },
              { key: "Format / Recipe", value: recipe?.name ?? "(pack-as-is)" },
              { key: "Context Target", value: `${Math.round(maxCtx / 1024)}K tokens  ([c] change)` },
              { key: "Output File", value: basename(st.outputPath) },
              { key: "Save Folder", value: st.outputPath.slice(0, Math.max(0, st.outputPath.length - basename(st.outputPath).length - 1)) || "." },
            ],
          },
        },
        "conv-hint": {
          type: "StatusBadge",
          props: {
            label: st.running
              ? "Conversion running — wait for verification or press Esc to cancel"
              : `${st.statusLine} · Press Enter to start converting`,
            status: st.running ? "warn" : st.statusLine.startsWith("Finished") ? "ok" : "info",
          },
        },
      },
    }
    renderGenUiSpec({ spec, store: createStateStore({}), frame, rect: summaryRect })
  }

  if (editRect) {
    if (st.editingOutput) {
      text(frame, editRect.x + 1, editRect.y, "Output Path:", frame.theme.primary)
      Input.Root(
        frame,
        {
          id: "convert-out-edit",
          label: "Output .rad path",
          value: st.outputPath,
          onValueChange: (val) => {
            st.outputPath = val
            st.outputEdited = true
          },
          onSubmit: () => {
            st.editingOutput = false
            onRedraw()
          },
        },
        (root) => Input.Field(root, { x: editRect.x + 14, y: editRect.y, columns: Math.max(12, editRect.columns - 15), rows: 1 }),
      )
    } else {
      text(
        frame,
        editRect.x + 1,
        editRect.y,
        truncate(`[o] Change output path   Command: rad-convert ${args.join(" ")}`, editRect.columns - 2),
        frame.theme.muted,
      )
    }
  }

  if (logRect && showLog) {
    const inner = drawBox(frame.cells, logRect, {
      border: "rounded",
      title: " Conversion Progress & Verification ",
      style: frame.styles.style(frame.theme.border),
      titleStyle: frame.styles.style(frame.theme.info),
    })
    ScrollArea.Root(
      frame,
      { id: "convert-step3-logs", label: "Conversion Output", total: st.logLines.length, stickToEnd: true, lines: st.logLines },
      (area) => ScrollArea.Viewport(area, { ...inner, x: inner.x + 1, columns: Math.max(1, inner.columns - 2) }),
    )
  }
}
