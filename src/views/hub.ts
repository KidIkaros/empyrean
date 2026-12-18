import {
  drawBox,
  drawMeter,
  type Frame,
  Input,
  type Rect,
  split,
  Table,
  text,
  truncate,
} from "tui"
import { type RadTuiUserConfig } from "../config.ts"
import {
  buildRadConvertCommandPreview,
  buildUnifiedFitCatalog,
  detectHardwareProfile,
  filterAndSortFitRows,
  type FitCategoryFilter,
  type FitFilterMode,
  type FitSortMode,
  type HardwareProfile,
  type UnifiedFitEntry,
} from "../fit.ts"
import { type HfSearchHit } from "../hf.ts"
import { renderButtonRowSuffix, renderSemanticButtonRow, shouldActivateListValue } from "../ui.ts"
import {
  type BenchContender,
  type PresetItem,
  type TelemetrySnapshot,
} from "../system.ts"
import { type ConvertState, renderConvertView } from "./convert.ts"
import { type DownloadState, renderDownloadView } from "./download.ts"

export type HubMode = "fit" | "convert" | "hf"

export interface HubState {
  mode: HubMode
  tunedMode: boolean
  fitFilter: FitFilterMode
  sortMode: FitSortMode
  categoryFilter: FitCategoryFilter
  showIncompatible: boolean
  searchQuery: string
  searchActive: boolean
  searchingHf: boolean
  selectedId: string
  ctxOptions: number[]
  ctxIndex: number
  recipeOverrideIndex: number
  liveHfHits: HfSearchHit[]
  preflightStatus: Record<string, { checking: boolean; ok?: boolean; summary?: string; error?: string }>
}

export function createInitialHubState(defaultMode: HubMode = "fit"): HubState {
  return {
    mode: defaultMode,
    tunedMode: true,
    fitFilter: "runnable",
    sortMode: "score",
    categoryFilter: "all",
    showIncompatible: false,
    searchQuery: "",
    searchActive: false,
    searchingHf: false,
    selectedId: "",
    ctxOptions: [65536, 32768, 16384, 4096],
    ctxIndex: 0,
    recipeOverrideIndex: 0,
    liveHfHits: [],
    preflightStatus: {},
  }
}

export function cycleFitFilter(st: HubState): FitFilterMode {
  const order: FitFilterMode[] = ["runnable", "perfect", "good+", "all"]
  const next = order[(order.indexOf(st.fitFilter) + 1) % order.length]!
  st.fitFilter = next
  return next
}

export function cycleSortMode(st: HubState): FitSortMode {
  const order: FitSortMode[] = ["score", "tps", "mem", "params", "name"]
  const next = order[(order.indexOf(st.sortMode) + 1) % order.length]!
  st.sortMode = next
  return next
}

export function cycleCategoryFilter(st: HubState): FitCategoryFilter {
  const order: FitCategoryFilter[] = ["all", "rad-hf", "local-convert", "installed", "coding", "moe", "multimodal"]
  const next = order[(order.indexOf(st.categoryFilter) + 1) % order.length]!
  st.categoryFilter = next
  return next
}

export function getHubFitRows(
  hub: HubState,
  opts: {
    tel: TelemetrySnapshot
    presets: PresetItem[]
    convertState: ConvertState
    scorecard: BenchContender[]
  },
): { hw: HardwareProfile; rows: UnifiedFitEntry[]; targetCtx: number } {
  const hw = detectHardwareProfile(opts.tel)
  const targetCtx = hub.ctxOptions[hub.ctxIndex] ?? 65536
  const all = buildUnifiedFitCatalog({
    hw,
    presets: opts.presets,
    convertSources: opts.convertState.sources,
    recipes: opts.convertState.recipes,
    scorecard: opts.scorecard,
    hfHits: hub.liveHfHits,
    targetCtx,
    tunedMode: hub.tunedMode,
  })
  const rows = filterAndSortFitRows(all, {
    fitFilter: hub.fitFilter,
    sortMode: hub.sortMode,
    categoryFilter: hub.categoryFilter,
    showIncompatible: hub.showIncompatible,
    query: hub.searchQuery,
  })
  return { hw, rows, targetCtx }
}

function fitGlyph(fitLevel: UnifiedFitEntry["fitLevel"]): string {
  switch (fitLevel) {
    case "Perfect":
      return "Perfect"
    case "Good":
      return "Good"
    case "Marginal":
      return "Tight"
    default:
      return "NoFit"
  }
}

export function renderHubView(
  frame: Frame,
  rect: Rect,
  hub: HubState,
  convertState: ConvertState,
  downloadState: DownloadState,
  cfg: RadTuiUserConfig,
  tel: TelemetrySnapshot,
  presets: PresetItem[],
  scorecard: BenchContender[],
  handlers: {
    onSelectConvertSource: (id: string) => void
    onSelectConvertRecipe: (name: string) => void
    onEnterConvertStep3: () => void
    onIncompatibleBlocked: (reason: string) => void
    onInspectHfRepo: (repoId: string) => void
    onStartHfDownload: () => void
    onTriggerFitEntry: (entry: UnifiedFitEntry) => void
    onSearchHfQuery: (query: string) => void
    onRedraw: () => void
    /** Direct semantic mode/action controls; keyboard behavior remains registry-owned. */
    onSetHubMode?: (mode: HubMode) => void
    onSetHfFeedTab?: (tab: import("../hf.ts").HfFeedTab) => void
    onCancelConversion?: () => void
    onAction?: (id: string) => boolean
  },
): void {
  const [barRect, bodyRect] = split(rect, "rows", [1, -1], 0)
  if (barRect) {
    const prefix = "Hub & Convert:"
    text(frame, barRect.x + 1, barRect.y, prefix, frame.theme.info)
    const compactModes = barRect.columns < 96
    const modes: Array<{ mode: HubMode; label: string }> = [
      { mode: "fit", label: compactModes ? "Fit" : "Hardware Fit (llmfit)" },
      { mode: "convert", label: compactModes ? "Convert" : "Local Convert (.rad)" },
      { mode: "hf", label: compactModes ? "HF" : "HF Hub" },
    ]
    const items = modes.map((entry) => ({
      id: `hub-mode-${entry.mode}`,
      label: `${hub.mode === entry.mode ? "● " : ""}${entry.label}`,
      active: hub.mode === entry.mode,
      onPress: () => handlers.onSetHubMode?.(entry.mode),
      disabled: !handlers.onSetHubMode,
    }))
    if (handlers.onAction) {
      items.push({
        id: "hub-mode-cycle",
        label: "m cycle",
        active: false,
        onPress: () => handlers.onAction?.("hub-mode"),
        disabled: false,
      })
    }
    renderSemanticButtonRow(
      frame,
      { x: barRect.x + prefix.length + 2, y: barRect.y, columns: Math.max(1, barRect.columns - prefix.length - 3), rows: 1 },
      items,
      { compact: true, gap: 2 },
    )
  }
  if (!bodyRect) return

  if (hub.mode === "hf") {
    renderDownloadView(
      frame,
      bodyRect,
      downloadState,
      cfg,
      handlers.onInspectHfRepo,
      handlers.onRedraw,
      handlers.onStartHfDownload,
      { onAction: handlers.onAction, onSetFeedTab: handlers.onSetHfFeedTab },
    )
    return
  }

  if (hub.mode === "convert") {
    renderConvertView(
      frame,
      bodyRect,
      convertState,
      handlers.onSelectConvertSource,
      handlers.onSelectConvertRecipe,
      handlers.onRedraw,
      {
        onEnterStep3: handlers.onEnterConvertStep3,
        onIncompatibleBlocked: handlers.onIncompatibleBlocked,
        onCycleCtx: () => handlers.onAction?.("convert-ctx"),
        onEditOutput: () => handlers.onAction?.("convert-output"),
        onStartConversion: () => handlers.onAction?.("convert-start"),
        onCancelConversion: handlers.onCancelConversion,
      },
    )
    return
  }

  // Primary "llmfit" Hardware-Scored Explorer mode
  const { hw, rows, targetCtx } = getHubFitRows(hub, { tel, presets, convertState, scorecard })
  if (!rows.some((r) => r.id === hub.selectedId)) {
    hub.selectedId = rows[0]?.id ?? ""
  }

  const showSearchRow = hub.searchActive || Boolean(hub.searchQuery.trim())
  const inspectorH = Math.max(7, Math.min(9, Math.floor(bodyRect.rows * 0.34)))
  const [hwStripRect, searchRect, tableRect, inspectorRect] = split(
    bodyRect,
    "rows",
    [1, showSearchRow ? 1 : 0, -1, inspectorH],
    0,
  )

  if (hwStripRect) {
    const ctxK = `${Math.round(targetCtx / 1024)}K`
    const tuneTag = hub.tunedMode ? "AUTO" : "RAW"
    const prefix = `RX 9060 XT ${hw.vramTotalGiB.toFixed(1)}G ·`
    text(frame, hwStripRect.x + 1, hwStripRect.y, prefix, frame.theme.muted)
    const compactControls = hwStripRect.columns < 96
    const controlItems = [
      { id: "fit-strip-tunemode", label: compactControls ? `a ${tuneTag}` : `[a]Tune:${tuneTag}`, onPress: () => handlers.onAction?.("fit-tunemode") },
      { id: "fit-strip-filter", label: compactControls ? `f ${hub.fitFilter}` : `[f]Fit:${hub.fitFilter}`, onPress: () => handlers.onAction?.("fit-filter") },
      { id: "fit-strip-sort", label: compactControls ? `o ${hub.sortMode}` : `[o]Sort:${hub.sortMode}`, onPress: () => handlers.onAction?.("fit-sort") },
      { id: "fit-strip-source", label: compactControls ? `c ${hub.categoryFilter}` : `[c]Src:${hub.categoryFilter}`, onPress: () => handlers.onAction?.("fit-source") },
      { id: "fit-strip-ctx", label: compactControls ? `x ${ctxK}` : `[x]Ctx:${ctxK}`, onPress: () => handlers.onAction?.("fit-ctx") },
      { id: "fit-strip-incompat", label: compactControls ? (hub.showIncompatible ? "u -incomp" : "u +incomp") : hub.showIncompatible ? "[u]-Incomp" : "[u]+Incomp", onPress: () => handlers.onAction?.("fit-incompat") },
    ]
    const endX = renderSemanticButtonRow(
      frame,
      { x: hwStripRect.x + prefix.length + 2, y: hwStripRect.y, columns: Math.max(1, hwStripRect.columns - prefix.length - 3), rows: 1 },
      controlItems.map((item) => ({ ...item, disabled: !handlers.onAction })),
      { compact: true, gap: 1 },
    )
    renderButtonRowSuffix(frame, endX + 1, hwStripRect.y, hwStripRect.x + hwStripRect.columns - 1, `(${rows.length})`)
  }

  if (showSearchRow && searchRect) {
    if (hub.searchActive) {
      text(frame, searchRect.x + 1, searchRect.y, "Search/HF:", frame.theme.primary)
      Input.Root(
        frame,
        {
          id: "hub-fit-search",
          label: "Search Catalog & Hugging Face",
          value: hub.searchQuery,
          placeholder: "filter or press Enter to search HF (e.g. qwen4, gemma4, exl3)...",
          onValueChange: (val) => (hub.searchQuery = val),
          onSubmit: (val) => {
            hub.searchActive = false
            const q = val.trim()
            if (q) handlers.onSearchHfQuery(q)
          },
        },
        (root) =>
          Input.Field(root, {
            x: searchRect.x + 12,
            y: searchRect.y,
            columns: Math.max(10, searchRect.columns - 14),
            rows: 1,
          }),
      )
      frame.focus("hub-fit-search")
    } else {
      const hfTag = hub.searchingHf ? " · querying HF Hub..." : " · [/] edit · [u] unsupported"
      text(
        frame,
        searchRect.x + 1,
        searchRect.y,
        truncate(`Filter: "${hub.searchQuery}" (${rows.length} match${hfTag})`, searchRect.columns - 2),
        frame.theme.info,
      )
    }
  }

  if (tableRect) {
    const tInner = drawBox(frame.cells, tableRect, {
      border: "rounded",
      title: ` Hardware-Scored Models (${rows.length}) · Enter = Inspect / Convert / Serve `,
      style: frame.styles.style(frame.theme.border),
      titleStyle: frame.styles.style({ ...frame.theme.primary, bold: true }),
    })

    if (rows.length === 0) {
      text(
        frame,
        tInner.x + 1,
        tInner.y,
        "No models matched filters. Press [f] Fit:all, [c] Src:all, or [u] show incompatible.",
        frame.theme.warning,
      )
    } else {
      const tw = Math.max(40, tInner.columns - 2)
      const wide = tw >= 116
      const tight = tw < 70
      const tableRows = rows.map((r) => {
        const cells = [
          r.installed ? "✓" : r.compatible ? " " : "✗",
          r.name,
        ]
        if (wide) cells.push(r.paramsLabel, r.format)
        cells.push(
          r.compatible ? r.score.toFixed(1) : "—",
          fitGlyph(r.fitLevel),
        )
        if (!tight) cells.push(r.runMode)
        cells.push(
          `${r.estMemGiB.toFixed(1)}G`,
          r.estTps > 0 ? `${r.estTps.toFixed(0)}/s` : "—",
        )
        if (!tight) cells.push(r.sourceLabel)
        return { value: r.id, cells }
      })

      Table.Root(
        frame,
        {
          id: "hub-fit-table",
          label: "Hardware-Scored Models",
          columns: [
            { label: "✓", width: 2, align: "left" },
            { label: "Model", align: "left" },
            ...(wide
              ? [
                  { label: "Params", width: 9, align: "right" as const },
                  { label: "Format", width: 10, align: "left" as const },
                ]
              : []),
            { label: "Score", width: 6, align: "right" },
            { label: "Fit", width: 8, align: "left" },
            ...(!tight ? [{ label: "Mode", width: 7, align: "left" as const }] : []),
            { label: "Mem", width: 7, align: "right" },
            { label: "tok/s", width: 6, align: "right" },
            ...(!tight ? [{ label: "Source", width: wide ? 14 : 12, align: "right" as const }] : []),
          ],
          rows: tableRows,
          highlighted: hub.selectedId,
          value: hub.selectedId,
          onHighlight: (val) => (hub.selectedId = val),
          onValueChange: (val, details) => {
            hub.selectedId = val
            const picked = rows.find((x) => x.id === val)
            if (picked && shouldActivateListValue(hub, val, details)) handlers.onTriggerFitEntry(picked)
          },
        },
        (root) => Table.Content(root, { ...tInner, x: tInner.x + 1, columns: tw }),
      )
    }
  }

  if (inspectorRect) {
    const sel = rows.find((r) => r.id === hub.selectedId) ?? rows[0]
    const iInner = drawBox(frame.cells, inspectorRect, {
      border: "rounded",
      title: sel ? ` ${sel.name} · ${sel.family} (${sel.drafter !== "none" ? sel.drafter : "Std"}) ` : " Inspector ",
      style: frame.styles.style(
        !sel
          ? frame.theme.border
          : !sel.compatible
            ? frame.theme.destructive
            : sel.fitLevel === "Perfect"
              ? frame.theme.success
              : sel.fitLevel === "Good"
                ? frame.theme.primary
                : frame.theme.warning,
      ),
      titleStyle: frame.styles.style({ ...frame.theme.selected, bold: true }),
    })

    if (!sel) {
      text(frame, iInner.x + 1, iInner.y, "Highlight any model above to inspect hardware fit and conversion.", frame.theme.muted)
      return
    }

    const [leftInfo, rightPlan] = split(
      { ...iInner, x: iInner.x + 1, columns: Math.max(20, iInner.columns - 2) },
      "columns",
      [-1, Math.max(30, Math.floor(iInner.columns * 0.52))],
      2,
    )

    if (leftInfo) {
      const lw = leftInfo.columns
      const scoreHdr = sel.compatible
        ? `Score ${sel.score.toFixed(1)}/100 · Fit:${sel.fitScore} Spd:${sel.speedScore} Qlt:${sel.qualityScore} Ctx:${sel.contextScore}`
        : `Unsupported: ${sel.incompatibleReason || "Incompatible"}`
      text(frame, leftInfo.x, leftInfo.y, truncate(scoreHdr, lw), sel.compatible ? frame.theme.primary : frame.theme.destructive)
      if (leftInfo.rows >= 2) {
        drawMeter(frame, { x: leftInfo.x, y: leftInfo.y + 1, columns: lw, rows: 1 }, sel.score / 100, {
          style: sel.fitLevel === "Perfect" ? frame.theme.success : sel.fitLevel === "Good" ? frame.theme.primary : frame.theme.warning,
        })
      }
      if (leftInfo.rows >= 3) {
        const memLine = `Memory: VRAM ${sel.estVramGiB.toFixed(1)}GB (${sel.memPctOfVram}%) + RAM ${sel.estRamGiB.toFixed(1)}GB · Est ${sel.estTps.toFixed(1)} tok/s @ ${Math.round(targetCtx / 1024)}K`
        text(frame, leftInfo.x, leftInfo.y + 2, truncate(memLine, lw), frame.theme.selected)
      }
      if (leftInfo.rows >= 4) {
        if (sel.compatible) {
          const deltaStr = `${sel.scoreDelta >= 0 ? "+" : ""}${sel.scoreDelta.toFixed(1)}, -${sel.vramSavedGiB.toFixed(1)}G`
          const liftLine = `Raw: ${sel.untunedRunMode} (${sel.untunedScore.toFixed(1)}) -> Tuned: ${sel.tunedRunMode} ${sel.tunedFitLevel} (${deltaStr})`
          text(
            frame,
            leftInfo.x,
            leftInfo.y + 3,
            truncate(liftLine, lw),
            sel.scoreDelta > 0 ? frame.theme.success : frame.theme.info,
          )
        } else {
          text(frame, leftInfo.x, leftInfo.y + 3, truncate(sel.notes, lw), frame.theme.muted)
        }
      }
      if (leftInfo.rows >= 5) {
        const leverLine =
          sel.appliedTechniques.length > 0 ? `Levers: ${sel.appliedTechniques.join(", ")}` : sel.notes
        text(frame, leftInfo.x, leftInfo.y + 4, truncate(leverLine, lw), frame.theme.muted)
      }
      if (leftInfo.rows >= 6 && sel.appliedTechniques.length > 0) {
        text(frame, leftInfo.x, leftInfo.y + 5, truncate(sel.notes, lw), frame.theme.muted)
      }
    }

    if (rightPlan) {
      const rw = rightPlan.columns
      const pre = hub.preflightStatus[sel.id]
      let chosenRecipe = sel.suggestedRecipe || "(pack-as-is)"
      if (sel.sourceKind === "local-convert" && convertState.recipes.length > 0 && hub.recipeOverrideIndex > 0) {
        chosenRecipe = convertState.recipes[hub.recipeOverrideIndex % convertState.recipes.length]?.name ?? chosenRecipe
      }
      const cmdPreview = buildRadConvertCommandPreview(sel, {
        recipeName: chosenRecipe,
        maxCtx: targetCtx,
      })

      const primaryLabel = sel.installed
        ? "Open Models"
        : sel.sourceKind === "rad-hf" || sel.sourceKind === "hf-live"
          ? "Inspect"
          : sel.compatible
            ? "Convert"
            : ""
      const actionSuffix = sel.installed
        ? sel.presetId
          ? "installed · opens Models tab ([t] auto-tune)"
          : "installed .rad · opens Models tab to serve"
        : sel.sourceKind === "rad-hf" || sel.sourceKind === "hf-live"
          ? `inspect & download ${sel.repoId}`
          : sel.compatible
            ? `open convert wizard · [e] recipe:${chosenRecipe} · [p] preflight`
            : "not directly convertible via rad-convert ([u] toggle)"

      const primaryEnd = primaryLabel
        ? renderSemanticButtonRow(
            frame,
            { x: rightPlan.x, y: rightPlan.y, columns: rw, rows: 1 },
            [{ id: "fit-inspector-primary", label: primaryLabel, onPress: () => handlers.onTriggerFitEntry(sel) }],
            { compact: false, gap: 1 },
          )
        : rightPlan.x
      renderButtonRowSuffix(frame, primaryEnd + 1, rightPlan.y, rightPlan.x + rw, actionSuffix)
      if (rightPlan.rows >= 2) {
        text(frame, rightPlan.x, rightPlan.y + 1, truncate(`$ ${cmdPreview}`, rw), frame.theme.code)
      }
      if (rightPlan.rows >= 3 && pre) {
        const pLine = pre.checking
          ? "Preflight: Running radcore / rad-convert --plan-only..."
          : pre.ok
            ? `Preflight OK: ${pre.summary}`
            : `Preflight Err: ${pre.error}`
        text(
          frame,
          rightPlan.x,
          rightPlan.y + 2,
          truncate(pLine, rw),
          pre.checking ? frame.theme.warning : pre.ok ? frame.theme.success : frame.theme.destructive,
        )
      }
      if (rightPlan.rows >= 4) {
        text(
          frame,
          rightPlan.x,
          rightPlan.y + rightPlan.rows - 1,
          truncate("[m] Wizard  [/] Search HF  [a] Tune/Raw  [t] Auto-Tune  [f] Fit  [o] Sort  [c] Source  [x] Ctx", rw),
          frame.theme.muted,
        )
      }
    }
  }
}
