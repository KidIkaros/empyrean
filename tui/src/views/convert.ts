import { type ChildProcess } from "node:child_process"
import { basename, join } from "node:path"
import { createStateStore, type Spec } from "@json-render/core"
import { drawBox, type Frame, Input, Listbox, type Rect, ScrollArea, split, text, truncate } from "tui"
import { PATHS } from "../config.ts"
import { renderGenUiSpec } from "../genui/renderer.ts"
import { findRadcoreBin, runRadcorePreflight } from "../radcore.ts"
import {
  buildConvertArgs,
  type ConvertSource,
  filterMatchingRecipes,
  type RecipeItem,
  runRadConvert,
  runRadConvertPlanCheck,
  verifyRadContainer,
} from "../system.ts"
import { renderButtonRowSuffix, renderSemanticButtonRow, shouldActivateListValue } from "../ui.ts"

export interface ConvertState {
  step: 1 | 2 | 3
  sources: ConvertSource[]
  recipes: RecipeItem[]
  filterQuery: string
  filterActive: boolean
  showIncompatible: boolean
  showAllRecipes: boolean
  selectedSourceId: string
  selectedRecipeName: string
  ctxOptions: number[]
  ctxIndex: number
  outputPath: string
  outputEdited: boolean
  editingOutput: boolean
  planChecking: boolean
  planResult: { ok: boolean; summary: string; error: string } | null
  running: boolean
  child: ChildProcess | null
  logLines: string[]
  statusLine: string
}

export function createInitialConvertState(sources: ConvertSource[], recipes: RecipeItem[]): ConvertState {
  const first = sources.find((s) => s.compatible !== false) ?? sources[0]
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
    showIncompatible: false,
    showAllRecipes: false,
    selectedSourceId: first?.id ?? "",
    selectedRecipeName: suggestedRecipe,
    ctxOptions: [65536, 32768, 16384, 4096],
    ctxIndex: 0,
    outputPath: join(PATHS.defaultRadOutDir, outName),
    outputEdited: false,
    editingOutput: false,
    planChecking: false,
    planResult: null,
    running: false,
    child: null,
    logLines: [],
    statusLine: "Ready",
  }
}

export function syncSelectedConvertSource(st: ConvertState, sourceId: string): void {
  st.selectedSourceId = sourceId
  st.planResult = null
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

export function getEffectiveQuantFlags(src: ConvertSource | undefined, recipeName: string): string[] | undefined {
  if (!src?.extraQuantFlags || src.extraQuantFlags.length === 0) return undefined
  if (recipeName === "(pack-as-is)" && src.extraQuantFlags.some((f) => f.includes("conv.weight=cast:dtype=bf16"))) {
    return ["*.weight=cast:dtype=bf16"]
  }
  if (recipeName !== "(pack-as-is)" && src.extraQuantFlags.length === 1 && src.extraQuantFlags[0] === "*.weight=cast:dtype=bf16") {
    return [
      "*.conv.weight=cast:dtype=bf16",
      "*.attn_gate.weight=cast:dtype=bf16",
      "*_norm.weight=cast:dtype=bf16",
      "token_embd.weight=cast:dtype=bf16",
    ]
  }
  return src.extraQuantFlags
}

export function runConvertPreflight(st: ConvertState, onRedraw: () => void): void {
  const src = st.sources.find((s) => s.id === st.selectedSourceId)
  if (!src || src.compatible === false) {
    st.planChecking = false
    st.planResult = src
      ? { ok: false, summary: "", error: src.incompatibleReason || "Incompatible model format" }
      : null
    onRedraw()
    return
  }
  const recipe = st.recipes.find((r) => r.name === st.selectedRecipeName)
  const maxCtx = st.ctxOptions[st.ctxIndex] ?? 65536
  const snapKey = `${src.id}|${recipe?.name ?? ""}|${maxCtx}`
  st.planChecking = true
  st.planResult = null
  onRedraw()

  const preflightPromise =
    !process.env.RADTUI_NO_RADCORE && findRadcoreBin()
      ? runRadcorePreflight({
          sourcePath: src.path,
          recipePath: recipe?.path ?? "",
          maxCtx,
          setFlags: recipe?.requiredSetFlags,
          quantFlags: getEffectiveQuantFlags(src, recipe?.name ?? "(pack-as-is)"),
        }).then(async (rcRes) => {
          if (rcRes) return { ok: rcRes.ok, summary: rcRes.summary, error: rcRes.error }
          return runRadConvertPlanCheck({
            sourcePath: src.path,
            outputPath: st.outputPath,
            recipePath: recipe?.path ?? "",
            maxCtx,
            setFlags: recipe?.requiredSetFlags,
            quantFlags: getEffectiveQuantFlags(src, recipe?.name ?? "(pack-as-is)"),
          })
        })
      : runRadConvertPlanCheck({
          sourcePath: src.path,
          outputPath: st.outputPath,
          recipePath: recipe?.path ?? "",
          maxCtx,
          setFlags: recipe?.requiredSetFlags,
          quantFlags: getEffectiveQuantFlags(src, recipe?.name ?? "(pack-as-is)"),
        })

  void preflightPromise.then((res) => {
    const curRecipe = st.recipes.find((r) => r.name === st.selectedRecipeName)
    const curKey = `${st.selectedSourceId}|${curRecipe?.name ?? ""}|${st.ctxOptions[st.ctxIndex] ?? 65536}`
    if (curKey !== snapKey) return
    st.planChecking = false
    st.planResult = { ok: res.ok, summary: res.summary, error: res.error }
    onRedraw()
  })
}

export function startConversion(
  st: ConvertState,
  onRedraw: () => void,
  onFinishedOk?: (outputPath: string) => void,
): void {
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
      setFlags: recipe?.requiredSetFlags,
      quantFlags: getEffectiveQuantFlags(src, recipe?.name ?? "(pack-as-is)"),
    },
    (line) => {
      st.logLines.push(line)
      if (st.logLines.length > 300) st.logLines.shift()
      onRedraw()
    },
    (rc) => {
      st.running = false
      st.child = null
      if (rc !== 0) {
        st.statusLine = `Conversion failed (exit ${rc}) — see log above`
        st.logLines.push(st.statusLine)
        onRedraw()
        return
      }
      // Exit code 0 proves nothing by itself — verify the container is structurally
      // sound before telling the user it is ready to serve.
      st.statusLine = "Verifying container..."
      st.logLines.push("=== verification ===")
      onRedraw()
      void verifyRadContainer(st.outputPath).then((verdict) => {
        if (verdict.ok) {
          st.statusLine = `Finished & verified: ${basename(st.outputPath)} (${verdict.summary})`
          st.logLines.push(`✓ verified: ${verdict.summary}`)
          st.logLines.push(st.statusLine)
          onFinishedOk?.(st.outputPath)
        } else {
          st.statusLine = `Conversion produced a broken container: ${verdict.summary}`
          st.logLines.push(`✗ verification failed: ${verdict.summary}`)
          st.logLines.push("The output file is NOT safe to serve. Check the recipe and source model, then reconvert.")
          st.logLines.push(st.statusLine)
        }
        onRedraw()
      })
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
  hooks?: {
    onEnterStep3?: () => void
    onIncompatibleBlocked?: (reason: string) => void
    onCycleCtx?: () => void
    onEditOutput?: () => void
    onStartConversion?: () => void
    onCancelConversion?: () => void
  },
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

  const activateSource = (val: string) => {
    const picked = st.sources.find((x) => x.id === val)
    if (picked?.compatible === false) {
      hooks?.onIncompatibleBlocked?.(picked.incompatibleReason || picked.compatNote)
      return
    }
    st.step = 2
  }

  const activateRecipe = (_val: string) => {
    st.step = 3
    hooks?.onEnterStep3?.()
  }

  if (st.step === 1) {
    const readyCount = st.sources.filter((s) => s.compatible !== false).length
    const incompatCount = st.sources.length - readyCount
    const visiblePool = st.showIncompatible ? st.sources : st.sources.filter((s) => s.compatible !== false)
    const q = st.filterQuery.trim().toLowerCase()
    const filtered = q ? visiblePool.filter((s) => s.name.toLowerCase().includes(q) || s.kind.includes(q) || s.modelType.toLowerCase().includes(q)) : visiblePool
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
        frame.focus("convert-filter")
      } else {
        const filterHint = st.filterQuery
          ? `Showing ${filtered.length} matching "${st.filterQuery}"  ([/] edit · [u] unsupported)`
          : st.showIncompatible
            ? `Showing all ${st.sources.length} models (${readyCount} convertible · ${incompatCount} unsupported · [u] hide)`
            : `Ready to convert: ${readyCount} model(s) (${incompatCount} incompatible hidden · [u] show why · [/] search)`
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
            : visiblePool.length === 0
              ? `No compatible conversion sources found (${incompatCount} unsupported · press [u] to inspect why).`
              : `No models match "${st.filterQuery}". Press [/] to change search.`,
          frame.theme.warning,
        )
      } else {
        Listbox.Root(
          frame,
          {
          typeahead: false,
            id: "convert-step1-list",
            label: "Downloaded Models",
            items: filtered.map((s) => {
              const kindLabel = s.kind === "hf" ? "HF   " : "GGUF "
              const gb = `${(s.sizeBytes / 1024 ** 3).toFixed(1)} GB`
              const badge = s.compatible === false ? "✗ " : "✓ "
              return { value: s.id, label: `${badge}${kindLabel} ${s.name}  (${gb})` }
            }),
            highlighted: st.selectedSourceId,
            value: st.selectedSourceId,
            activation: "manual",
            onHighlight: onSelectSource,
            onValueChange: (val, details) => {
              onSelectSource(val)
              if (shouldActivateListValue(st, `source:${val}`, details)) activateSource(val)
            },
          },
          (root) => Listbox.Content(root, { ...inner, x: inner.x + 1, columns: Math.max(1, inner.columns - 2) }),
        )
      }
    }

    if (noteRect) {
      const src = st.sources.find((s) => s.id === st.selectedSourceId)
      if (src) {
        const incompatible = src.compatible === false
        text(
          frame,
          noteRect.x + 1,
          noteRect.y,
          truncate(incompatible ? `Unsupported: ${src.incompatibleReason || src.compatNote}` : `Note: ${src.compatNote}`, noteRect.columns - 2),
          incompatible ? frame.theme.warning : frame.theme.info,
        )
        if (!incompatible) {
          renderSemanticButtonRow(
            frame,
            { x: noteRect.x + 1, y: noteRect.y + 1, columns: 16, rows: 1 },
            [{ id: "convert-step1-continue", label: "Continue", onPress: () => activateSource(src.id) }],
            { compact: false, gap: 1 },
          )
          text(frame, noteRect.x + 18, noteRect.y + 1, "or Enter/double-click the model", frame.theme.primary)
        } else {
          text(
            frame,
            noteRect.x + 1,
            noteRect.y + 1,
            "Cannot convert to .rad directly — use BF16 HF weights, a pre-built .rad, or run GGUF in rxinfer.",
            frame.theme.muted,
          )
        }
      }
    }
    return
  }

  if (st.step === 2) {
    const src = st.sources.find((s) => s.id === st.selectedSourceId)
    const choices = st.showAllRecipes ? st.recipes : filterMatchingRecipes(src, st.recipes, false)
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
          ? `Showing all ${st.recipes.length} recipes ([a] show usable matching only)`
          : `Showing ${choices.length} compatible recipe(s) for this model ([a] show all ${st.recipes.length})`,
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
          typeahead: false,
          id: "convert-step2-list",
          label: "Recipes",
          items: choices.map((r) => {
            const tags: string[] = []
            if (r.name === src?.suggestedRecipe && r.name !== "(pack-as-is)") tags.push("★ Recommended")
            if (r.requiresCalib && !process.env.CALIB?.trim()) tags.push("needs $CALIB")
            if (r.requiresImatrix) tags.push("needs --imatrix")
            return {
              value: r.name,
              label: tags.length > 0 ? `${r.name}  (${tags.join(", ")})` : r.name,
            }
          }),
          highlighted: st.selectedRecipeName,
          value: st.selectedRecipeName,
          activation: "manual",
          onHighlight: onSelectRecipe,
          onValueChange: (val, details) => {
            onSelectRecipe(val)
            if (shouldActivateListValue(st, `recipe:${val}`, details)) activateRecipe(val)
          },
        },
        (root) => Listbox.Content(root, { ...inner, x: inner.x + 1, columns: Math.max(1, inner.columns - 2) }),
      )
    }

    if (noteRect) {
      const rec = choices.find((r) => r.name === st.selectedRecipeName)
      text(frame, noteRect.x + 1, noteRect.y, truncate(rec?.summary ?? "", noteRect.columns - 2), frame.theme.info)
      renderSemanticButtonRow(
        frame,
        { x: noteRect.x + 1, y: noteRect.y + 1, columns: 20, rows: 1 },
        [{ id: "convert-step2-continue", label: "Verify & Review", onPress: () => activateRecipe(st.selectedRecipeName) }],
        { compact: false, gap: 1 },
      )
      text(frame, noteRect.x + 23, noteRect.y + 1, "or Enter/double-click · Esc back", frame.theme.primary)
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
    setFlags: recipe?.requiredSetFlags,
    quantFlags: getEffectiveQuantFlags(src, recipe?.name ?? "(pack-as-is)"),
  })

  const showLog = st.running || st.logLines.length > 0
  const [summaryRect, editRect, logRect] = split(contentRect, "rows", [showLog ? 9 : 12, st.editingOutput ? 2 : 1, -1], 1)

  const conversionFailed =
    st.statusLine.startsWith("Conversion failed") || st.statusLine.startsWith("Conversion produced")
  const preflightTone = st.running
    ? "warning"
    : conversionFailed
      ? "error"
      : st.statusLine.startsWith("Finished")
        ? "success"
        : st.planChecking
          ? "warning"
          : st.planResult?.ok
            ? "success"
            : st.planResult && !st.planResult.ok
              ? "error"
              : "primary"
  const preflightLabel = st.running
    ? "Conversion running — wait for verification or press Esc to cancel"
    : conversionFailed
      ? `✗ ${st.statusLine}`
      : st.statusLine.startsWith("Finished")
        ? st.statusLine
        : st.planChecking
          ? "Running rad-convert --plan-only pre-flight check..."
          : st.planResult?.ok
            ? `✓ Pre-flight passed (${st.planResult.summary}) · Press Enter to start converting`
            : st.planResult && !st.planResult.ok
              ? `✗ Pre-flight refused: ${st.planResult.error}`
              : `${st.statusLine} · Press Enter to start converting`
  const preflightStatus = st.running || st.planChecking
    ? "warn"
    : conversionFailed
      ? "error"
      : st.statusLine.startsWith("Finished") || st.planResult?.ok
        ? "ok"
        : st.planResult && !st.planResult.ok
          ? "error"
          : "info"

  if (summaryRect) {
    const spec: Spec = {
      root: "conv-review",
      elements: {
        "conv-review": {
          type: "Panel",
          props: {
            title: st.running ? "Converting..." : st.planResult?.ok ? "✓ Verified & Ready to Convert" : "Review Conversion Plan",
            tone: preflightTone,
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
            label: preflightLabel,
            status: preflightStatus,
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
      frame.focus("convert-out-edit")
    } else {
      const primaryLabel = st.running ? "Converting..." : "Start Conversion"
      const primaryEnd = renderSemanticButtonRow(
        frame,
        { x: editRect.x + 1, y: editRect.y, columns: Math.min(24, editRect.columns - 2), rows: 1 },
        [{
          id: "convert-start-primary",
          label: primaryLabel,
          disabled: st.running || !hooks?.onStartConversion,
          onPress: () => hooks?.onStartConversion?.(),
        }],
        { compact: false, gap: 1 },
      )
      const controlEnd = renderSemanticButtonRow(
        frame,
        { x: primaryEnd + 1, y: editRect.y, columns: Math.max(0, editRect.x + editRect.columns - primaryEnd - 2), rows: 1 },
        [
          { id: "convert-change-ctx", label: `c ctx:${Math.round(maxCtx / 1024)}K`, disabled: st.running || !hooks?.onCycleCtx, onPress: () => hooks?.onCycleCtx?.() },
          { id: "convert-change-output", label: "o output", disabled: st.running || !hooks?.onEditOutput, onPress: () => hooks?.onEditOutput?.() },
          ...(st.running ? [{ id: "convert-cancel", label: "cancel", disabled: !hooks?.onCancelConversion, onPress: () => hooks?.onCancelConversion?.() }] : []),
        ],
        { compact: true, gap: 1 },
      )
      renderButtonRowSuffix(
        frame,
        controlEnd + 1,
        editRect.y,
        editRect.x + editRect.columns - 1,
        `Command: rad-convert ${args.join(" ")}`,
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
