import { basename } from "node:path"
import { createStateStore, type Spec } from "@json-render/core"
import { drawBox, type Frame, Input, Listbox, type Rect, ScrollArea, split, text, truncate } from "tui"
import { type RadTuiUserConfig } from "../config.ts"
import { renderGenUiSpec } from "../genui/renderer.ts"
import {
  buildDownloadPlan,
  CURATED_HF_REPOS,
  fetchDynamicHfFeed,
  type HfDownloadPlan,
  type HfFeedTab,
  type HfRepoInspection,
  type HfSearchHit,
  inspectHfRepo,
  runDownloadAndAutoConvert,
  searchHfModels,
} from "../hf.ts"
import { filterMatchingRecipes, type RecipeItem } from "../system.ts"
import { renderButtonRowSuffix, renderSemanticButton, renderSemanticButtonRow, shouldActivateListValue } from "../ui.ts"

export interface DownloadState {
  step: 1 | 2 | 3
  query: string
  inputActive: boolean
  searching: boolean
  inspecting: boolean
  feedTab: HfFeedTab
  feedLoaded: boolean
  feedItems: HfSearchHit[]
  searchHits: HfSearchHit[]
  selectedRepoId: string
  recipes: RecipeItem[]
  inspection: HfRepoInspection | null
  selectedFile: string
  autoConvert: boolean
  recipeChoices: RecipeItem[]
  recipeIndex: number
  ctxOptions: number[]
  ctxIndex: number
  plan: HfDownloadPlan | null
  running: boolean
  phase: string
  cancelFn: (() => void) | null
  logLines: string[]
  statusLine: string
  doneOk: boolean
  finalRadPath: string
}

export function createInitialDownloadState(recipes: RecipeItem[], defaultAutoConvert = true): DownloadState {
  return {
    step: 1,
    query: "",
    inputActive: false,
    searching: false,
    inspecting: false,
    feedTab: "radiance",
    feedLoaded: false,
    feedItems: [],
    searchHits: [],
    selectedRepoId: CURATED_HF_REPOS[0]?.id ?? "",
    recipes,
    inspection: null,
    selectedFile: "",
    autoConvert: defaultAutoConvert,
    recipeChoices: recipes,
    recipeIndex: 0,
    ctxOptions: [65536, 32768, 16384, 4096],
    ctxIndex: 0,
    plan: null,
    running: false,
    phase: "Ready",
    cancelFn: null,
    logLines: [],
    statusLine: "Pick a model below or press [/] to enter any Hugging Face repo (org/model) or search.",
    doneOk: false,
    finalRadPath: "",
  }
}

export function rebuildDownloadPlan(st: DownloadState, cfg: RadTuiUserConfig): void {
  if (!st.inspection) {
    st.plan = null
    return
  }
  const chosenRecipe = st.recipeChoices[st.recipeIndex]?.name ?? st.inspection.suggestedRecipe ?? "(pack-as-is)"
  const maxCtx = st.ctxOptions[st.ctxIndex] ?? 65536
  st.plan = buildDownloadPlan(
    st.inspection,
    {
      selectedFile: st.selectedFile,
      destRoot: cfg.hfDownloadDir,
      recipeName: chosenRecipe,
      maxCtx,
      autoConvert: st.autoConvert,
    },
    st.recipes,
  )
}

export function applyInspectionResult(st: DownloadState, ins: HfRepoInspection, cfg: RadTuiUserConfig): void {
  st.inspection = ins
  st.selectedFile = ins.suggestedFile
  st.autoConvert = ins.needsConvert && ins.convertSupported ? cfg.autoConvertDownloads : false

  const pseudoSource = {
    id: ins.repoId,
    name: ins.repoId,
    kind: (ins.format === "gguf" ? "gguf" : "hf") as "hf" | "gguf",
    path: ins.repoId,
    sizeBytes: ins.estimatedBytes,
    modelType: ins.modelType,
    suggestedRecipe: ins.suggestedRecipe || "(pack-as-is)",
    compatNote: ins.compatNote,
  }
  st.recipeChoices = filterMatchingRecipes(pseudoSource, st.recipes)
  const recIdx = st.recipeChoices.findIndex((r) => r.name === ins.suggestedRecipe)
  st.recipeIndex = recIdx >= 0 ? recIdx : 0
  rebuildDownloadPlan(st, cfg)
  st.step = 2
}

export async function loadDynamicFeed(
  st: DownloadState,
  tab: HfFeedTab,
  onRedraw: () => void,
): Promise<void> {
  st.feedTab = tab
  st.searchHits = []
  st.query = ""
  st.searching = true
  const tabLabel = tab === "radiance" ? "Live Radiance .rad" : tab === "gguf" ? "Trending GGUF" : "Trending HF"
  st.statusLine = `Loading ${tabLabel} feed from Hugging Face...`
  onRedraw()
  try {
    const items = await fetchDynamicHfFeed(tab, 18)
    st.feedItems = items
    st.feedLoaded = true
    if (items.length > 0 && !items.some((i) => i.id === st.selectedRepoId)) {
      st.selectedRepoId = items[0]!.id
    }
    st.statusLine =
      items.length > 0
        ? `Loaded ${items.length} ${tabLabel} repo(s) · [/] search all of HF`
        : "HF returned no hits; showing offline fallback."
  } catch (err) {
    st.feedLoaded = true
    st.statusLine = `Offline fallback (${String(err).slice(0, 80)})`
  } finally {
    st.searching = false
    onRedraw()
  }
}

export async function submitQueryOrRepo(
  st: DownloadState,
  cfg: RadTuiUserConfig,
  onRedraw: () => void,
): Promise<void> {
  const raw = st.query.trim()
  if (!raw) {
    st.searchHits = []
    st.statusLine = "Showing curated Radiance models."
    onRedraw()
    return
  }
  if (raw.includes("/") && !raw.includes(" ")) {
    await inspectSelectedRepo(st, raw, cfg, onRedraw)
    return
  }
  st.searching = true
  st.statusLine = `Searching Hugging Face for "${raw}"...`
  onRedraw()
  try {
    const hits = await searchHfModels(raw, 12)
    st.searchHits = hits
    st.selectedRepoId = hits[0]?.id ?? ""
    st.statusLine = hits.length > 0 ? `Found ${hits.length} repo(s) for "${raw}".` : `No repos matched "${raw}".`
  } catch (err) {
    st.statusLine = `HF search error: ${String(err).slice(0, 120)}`
  } finally {
    st.searching = false
    onRedraw()
  }
}

export async function inspectSelectedRepo(
  st: DownloadState,
  repoId: string,
  cfg: RadTuiUserConfig,
  onRedraw: () => void,
): Promise<void> {
  if (!repoId.trim() || st.inspecting) return
  st.inspecting = true
  st.statusLine = `Inspecting ${repoId} via hf CLI...`
  onRedraw()
  try {
    const ins = await inspectHfRepo(repoId.trim(), st.recipes)
    applyInspectionResult(st, ins, cfg)
    st.statusLine = ins.formatSummary
  } catch (err) {
    st.statusLine = `Could not inspect ${repoId}: ${String(err).slice(0, 140)}`
  } finally {
    st.inspecting = false
    onRedraw()
  }
}

export function startHfDownload(
  st: DownloadState,
  cfg: RadTuiUserConfig,
  onRedraw: () => void,
  onFinishedOk: (radPath: string) => void,
): void {
  if (st.running || !st.plan) return
  if (st.plan.inspection.format === "unknown") {
    st.statusLine = "Repo has no .rad, .safetensors, or .gguf files to download."
    onRedraw()
    return
  }
  st.step = 3
  st.running = true
  st.doneOk = false
  st.finalRadPath = ""
  st.logLines = []
  st.phase = `Starting download for ${st.plan.inspection.repoId}...`
  onRedraw()

  const handle = runDownloadAndAutoConvert(st.plan, {
    cfg,
    onPhase: (phase) => {
      st.phase = phase
      onRedraw()
    },
    onOutput: (line) => {
      st.logLines.push(line)
      if (st.logLines.length > 300) st.logLines.shift()
      onRedraw()
    },
    onDone: (res) => {
      st.running = false
      st.cancelFn = null
      st.doneOk = res.ok
      st.finalRadPath = res.finalRadPath
      st.phase = res.message
      st.statusLine = res.message
      st.logLines.push(res.message)
      if (res.ok && res.finalRadPath) {
        onFinishedOk(res.finalRadPath)
      }
      onRedraw()
    },
  })
  st.cancelFn = handle.cancel
}

export function renderDownloadView(
  frame: Frame,
  rect: Rect,
  st: DownloadState,
  cfg: RadTuiUserConfig,
  onInspectRepo: (repoId: string) => void,
  onRedraw: () => void,
  onStartDownload?: () => void,
  ui?: {
    onAction?: (id: string) => boolean
    onSetFeedTab?: (tab: HfFeedTab) => void
  },
): void {
  const [stepHeaderRect, contentRect] = split(rect, "rows", [2, -1])
  if (!stepHeaderRect || !contentRect) return

  const stepTitles: Record<1 | 2 | 3, string> = {
    1: "Step 1 of 3 · Download from Hugging Face (Auto-Detects Format)",
    2: "Step 2 of 3 · Format Check & Auto-Convert Plan",
    3: "Step 3 of 3 · Downloading & Converting to .rad",
  }
  text(frame, stepHeaderRect.x + 1, stepHeaderRect.y, truncate(stepTitles[st.step], stepHeaderRect.columns - 2), {
    ...frame.theme.primary,
    bold: true,
  })
  text(
    frame,
    stepHeaderRect.x + 1,
    stepHeaderRect.y + 1,
    "─".repeat(Math.max(1, stepHeaderRect.columns - 2)),
    frame.theme.muted,
  )

  if (st.step === 1) {
    const [queryRect, listRect, noteRect] = split(contentRect, "rows", [st.inputActive ? 2 : 1, -1, 3])
    if (queryRect) {
      if (st.inputActive) {
        text(frame, queryRect.x + 1, queryRect.y, "HF Repo/Search:", frame.theme.primary)
        Input.Root(
          frame,
          {
            id: "hf-query-input",
            label: "HF Repo or Search",
            value: st.query,
            placeholder: "e.g. org/repo or keywords (qwen4, gemma4)...",
            onValueChange: (val) => (st.query = val),
            onSubmit: () => {
              st.inputActive = false
              void submitQueryOrRepo(st, cfg, onRedraw)
            },
          },
          (root) =>
            Input.Field(root, { x: queryRect.x + 17, y: queryRect.y, columns: Math.max(10, queryRect.columns - 18), rows: 1 }),
        )
        frame.focus("hf-query-input")
      } else {
        const feedButton = (tab: HfFeedTab, label: string) => ({
          id: `hf-feed-${tab}`,
          label: `${st.feedTab === tab ? "● " : ""}${label}`,
          active: st.feedTab === tab,
          disabled: !ui?.onSetFeedTab,
          onPress: () => ui?.onSetFeedTab?.(tab),
        })
        const endX = renderSemanticButtonRow(
          frame,
          { x: queryRect.x + 1, y: queryRect.y, columns: queryRect.columns - 2, rows: 1 },
          [
            {
              id: "hf-open-search",
              label: "/ search",
              disabled: false,
              onPress: () => {
                st.inputActive = true
                onRedraw()
              },
            },
            { id: "hf-cycle-feed", label: "[f] Feed:", disabled: !ui?.onAction, onPress: () => ui?.onAction?.("hf-feed") },
            feedButton("radiance", ".rad"),
            feedButton("gguf", "GGUF"),
            feedButton("trending", "Trending"),
            { id: "hf-refresh-feed", label: "r refresh", disabled: !ui?.onAction, onPress: () => ui?.onAction?.("hf-refresh") },
          ],
          { compact: true, gap: 1 },
        )
        const status = st.inspecting
          ? ` inspecting ${st.selectedRepoId || st.query}...`
          : st.searching
            ? ` ${st.statusLine}`
            : st.searchHits.length > 0
              ? ` search "${st.query}" (${st.searchHits.length})`
              : ""
        renderButtonRowSuffix(frame, endX + 1, queryRect.y, queryRect.x + queryRect.columns - 1, status)
      }
    }

    const formatHit = (h: HfSearchHit) => {
      const tag = h.formatHint === "rad" || h.isRadiance ? "[RAD]         " : h.formatHint === "gguf" ? "[GGUF · raw]  " : "[HF->RAD]     "
      return {
        value: h.id,
        label: `${tag} ${h.id}  (♥ ${h.likes})`,
        hint: h.isRadiance
          ? `Radiance repo (${h.downloads.toLocaleString()} dl) — downloads .rad & autotunes into Fleet`
          : h.formatHint === "gguf"
            ? `GGUF repo (${h.downloads.toLocaleString()} dl) — downloads raw GGUF (use .rad or HF BF16 for Radiance conversion)`
            : `HF repo (${h.downloads.toLocaleString()} dl) — downloads, converts to .rad & autotunes into Fleet`,
      }
    }

    const items =
      st.searchHits.length > 0
        ? st.searchHits.map(formatHit)
        : st.feedItems.length > 0
          ? st.feedItems.map(formatHit)
          : CURATED_HF_REPOS.map((c) => ({
              value: c.id,
              label: `${c.tag === "RAD" ? "[RAD]         " : "[AUTO-CONVERT]"} ${c.label}`,
              hint: c.hint,
            }))

    if (items.length > 0 && !items.some((i) => i.value === st.selectedRepoId)) {
      st.selectedRepoId = items[0]!.value
    }

    if (listRect) {
      const title =
        st.searchHits.length > 0
          ? ` Hugging Face Search (${st.searchHits.length}) `
          : st.feedItems.length > 0
            ? ` Live Hugging Face Feed (${st.feedTab}) `
            : " Quick Picks & Custom Repos "
      const inner = drawBox(frame.cells, listRect, {
        border: "rounded",
        title,
        style: frame.styles.style(frame.theme.border),
        titleStyle: frame.styles.style(frame.theme.primary),
      })
      if (items.length === 0) {
        text(frame, inner.x + 1, inner.y, "No matching repositories. Press [/] to search again.", frame.theme.warning)
      } else {
        Listbox.Root(
          frame,
          {
          typeahead: false,
            id: "hf-repo-list",
            label: "HF Repositories",
            items: items.map((i) => ({ value: i.value, label: i.label })),
            highlighted: st.selectedRepoId,
            value: st.selectedRepoId,
            activation: "manual",
            onHighlight: (val) => (st.selectedRepoId = val),
            onValueChange: (val, details) => {
              st.selectedRepoId = val
              if (shouldActivateListValue(st, `repo:${val}`, details)) onInspectRepo(val)
            },
          },
          (root) => Listbox.Content(root, { ...inner, x: inner.x + 1, columns: Math.max(1, inner.columns - 2) }),
        )
      }
    }

    if (noteRect) {
      const current = items.find((i) => i.value === st.selectedRepoId)
      const firstLine = st.inspecting || st.searching ? st.statusLine : current?.hint || st.statusLine
      text(frame, noteRect.x + 1, noteRect.y, truncate(firstLine, noteRect.columns - 2), frame.theme.muted)
      const inspectEnd = renderSemanticButtonRow(
        frame,
        { x: noteRect.x + 1, y: noteRect.y + 1, columns: noteRect.columns - 2, rows: 1 },
        [{
          id: "hf-inspect-selected",
          label: "Inspect Repo",
          disabled: !st.selectedRepoId || st.inspecting,
          onPress: () => onInspectRepo(st.selectedRepoId),
        }],
        { compact: false, gap: 1 },
      )
      renderButtonRowSuffix(
        frame,
        inspectEnd + 1,
        noteRect.y + 1,
        noteRect.x + noteRect.columns - 1,
        "or Enter/double-click a repo · downloads go to USB SSD",
      )
    }
    return
  }

  if (st.step === 2) {
    const ins = st.inspection
    if (!ins || !st.plan) {
      text(frame, contentRect.x + 1, contentRect.y, "No repo inspected yet. Press Esc to go back.", frame.theme.warning)
      return
    }
    const selectableFiles = ins.format === "rad" ? ins.radFiles : ins.format === "gguf" ? ins.ggufFiles : []
    const multiFile = selectableFiles.length > 1
    const [fileRect, planRect] = split(contentRect, "rows", multiFile ? [7, -1] : [0, -1], multiFile ? 1 : 0)

    if (multiFile && fileRect) {
      const inner = drawBox(frame.cells, fileRect, {
        border: "rounded",
        title: ` Pick ${ins.format === "rad" ? ".rad Container" : ".gguf Quant"} (${selectableFiles.length} available) `,
        style: frame.styles.style(frame.theme.border),
        titleStyle: frame.styles.style(frame.theme.info),
      })
      Listbox.Root(
        frame,
        {
          typeahead: false,
          id: "hf-file-picker",
          label: "Repo Files",
          items: selectableFiles.map((f) => ({ value: f, label: f })),
          highlighted: st.selectedFile,
          value: st.selectedFile,
          activation: "manual",
          onHighlight: (val) => {
            st.selectedFile = val
            rebuildDownloadPlan(st, cfg)
          },
          onValueChange: (val, details) => {
            st.selectedFile = val
            rebuildDownloadPlan(st, cfg)
            if (!shouldActivateListValue(st, `file:${val}`, details)) return
            if (onStartDownload) {
              onStartDownload()
            } else {
              startHfDownload(st, cfg, onRedraw, () => {})
            }
          },
        },
        (root) => Listbox.Content(root, { ...inner, x: inner.x + 1, columns: Math.max(1, inner.columns - 2) }),
      )
    }

    if (planRect) {
      const [planContentRect, planActionsRect] = split(planRect, "rows", [-1, 1], 0)
      const isRad = ins.format === "rad"
      const unsupportedConvert = ins.needsConvert && !ins.convertSupported
      const panelTitle = isRad
        ? "✓ Already Radiance (.rad) — Ready to Serve After Download"
        : ins.format === "unknown"
          ? "⚠ Unknown Format — Nothing Convertible Detected"
          : unsupportedConvert
            ? ins.format === "gguf"
              ? "⚠ GGUF Usually Not Convertible to .rad — Downloads Raw GGUF Only (use .rad or HF BF16 for Radiance)"
              : "⚠ Unsupported HF Quant/Architecture — Not Directly Convertible to .rad"
            : "⚡ Not in .rad Format — Will Auto-Convert After Download"
      const autoLabel = !ins.needsConvert
        ? "Skipped (already Radiance .rad)"
        : unsupportedConvert
          ? st.autoConvert
            ? "Forced ON (experimental — may be refused)  ([a] toggle)"
            : "OFF -> Download raw only  ([a] force try)"
          : st.autoConvert
            ? "ON -> Auto-converts to .rad  ([a] toggle)"
            : "OFF -> Download raw only  ([a] toggle)"
      const sizeStr = ins.estimatedBytes > 0 ? `${(ins.estimatedBytes / 1024 ** 3).toFixed(1)} GB repo` : "Unknown size"

      const spec: Spec = {
        root: "hf-plan-root",
        elements: {
          "hf-plan-root": {
            type: "Panel",
            props: {
              title: panelTitle,
              tone: isRad ? "success" : ins.format === "unknown" ? "error" : "warning",
            },
            children: ["hf-plan-kv", "hf-plan-badge"],
          },
          "hf-plan-kv": {
            type: "KeyValueList",
            props: {
              items: [
                { key: "Repository", value: `${ins.repoId}  (${sizeStr}${ins.gated ? " · gated" : ""})` },
                { key: "Format Check", value: ins.formatSummary },
                { key: "Selected File", value: st.plan.selectedFile || "(full HF checkpoint weights)" },
                { key: "Auto-Convert", value: autoLabel },
                ...(ins.needsConvert && st.autoConvert
                  ? [
                      {
                        key: "Recipe & Ctx",
                        value: `${st.plan.recipeName}  ·  ${Math.round(st.plan.maxCtx / 1024)}K ctx  ([e] recipe · [c] ctx)`,
                      },
                    ]
                  : []),
                {
                  key: "Final Output",
                  value: isRad || st.autoConvert ? st.plan.outputRadPath : st.plan.downloadDir,
                },
              ],
            },
          },
          "hf-plan-badge": {
            type: "StatusBadge",
            props: {
              label: multiFile
                ? `${ins.compatNote}  (Enter/double-click a file above or Download below)`
                : `${ins.compatNote}  ·  Press Enter to start`,
              status: isRad ? "ok" : ins.format === "unknown" ? "error" : "info",
            },
          },
        },
      }
      renderGenUiSpec({ spec, store: createStateStore({}), frame, rect: planContentRect ?? planRect, idPrefix: "hf-plan" })
      if (planActionsRect) {
        let x = planActionsRect.x + 1
        const downloadWidth = Math.min(12, Math.max(0, planActionsRect.columns - 2))
        renderSemanticButton(frame, { x, y: planActionsRect.y, columns: downloadWidth, rows: 1 }, {
          id: "hf-start-download",
          label: "Download",
          disabled: st.running || !st.plan,
          style: frame.theme.success,
          onPress: () => {
            if (onStartDownload) onStartDownload()
            else startHfDownload(st, cfg, onRedraw, () => {})
          },
        })
        x += downloadWidth + 2
        renderSemanticButtonRow(
          frame,
          { x, y: planActionsRect.y, columns: Math.max(0, planActionsRect.x + planActionsRect.columns - x - 1), rows: 1 },
          [
            ...(ins.needsConvert ? [{ id: "hf-plan-autoconvert", label: `a auto:${st.autoConvert ? "on" : "off"}`, onPress: () => ui?.onAction?.("hf-autoconvert"), disabled: !ui?.onAction }] : []),
            ...(st.recipeChoices.length > 0 ? [{ id: "hf-plan-recipe", label: "e recipe", onPress: () => ui?.onAction?.("hf-recipe"), disabled: !ui?.onAction }] : []),
            { id: "hf-plan-ctx", label: `c ctx:${Math.round((st.plan?.maxCtx ?? 65536) / 1024)}K`, onPress: () => ui?.onAction?.("hf-ctx"), disabled: !ui?.onAction },
          ],
          { compact: true, gap: 1 },
        )
      }
    }
    return
  }

  // Step 3: Live Progress
  const [statusRect, logRect] = split(contentRect, "rows", [6, -1], 1)
  if (statusRect) {
    const spec: Spec = {
      root: "hf-run-status",
      elements: {
        "hf-run-status": {
          type: "Panel",
          props: {
            title: st.running ? "Working..." : st.doneOk ? "✓ Complete — Added to Model Library" : "Stopped / Failed",
            tone: st.running ? "warning" : st.doneOk ? "success" : "error",
          },
          children: ["hf-run-kv", "hf-run-badge"],
        },
        "hf-run-kv": {
          type: "KeyValueList",
          props: {
            items: [
              { key: "Repo", value: st.plan?.inspection.repoId ?? st.selectedRepoId },
              {
                key: "Target File",
                value: st.finalRadPath ? basename(st.finalRadPath) : basename(st.plan?.outputRadPath || "model.rad"),
              },
            ],
          },
        },
        "hf-run-badge": {
          type: "StatusBadge",
          props: {
            label: st.phase,
            status: st.running ? "warn" : st.doneOk ? "ok" : "error",
          },
        },
      },
    }
    renderGenUiSpec({ spec, store: createStateStore({}), frame, rect: statusRect })
  }

  if (logRect) {
    const inner = drawBox(frame.cells, logRect, {
      border: "rounded",
      title: st.running ? " hf CLI & rad-convert Output (Esc cancels) " : " Output Log (Esc back) ",
      style: frame.styles.style(frame.theme.border),
      titleStyle: frame.styles.style(frame.theme.info),
    })
    ScrollArea.Root(
      frame,
      { id: "hf-progress-log", label: "Download Output", total: st.logLines.length, stickToEnd: true, lines: st.logLines },
      (area) => ScrollArea.Viewport(area, { ...inner, x: inner.x + 1, columns: Math.max(1, inner.columns - 2) }),
    )
  }
}
