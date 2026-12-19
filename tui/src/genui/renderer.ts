import {
  type Spec,
  type StateStore,
  createMixedStreamParser,
  applySpecPatch,
  evaluateVisibility,
  resolveElementProps,
} from "@json-render/core"
import {
  type ComponentRegistry,
  createSession,
  renderSession,
  standardComponents,
} from "@json-render/tui"
import {
  drawBox,
  drawMeter,
  drawSparkline,
  type Frame,
  paint,
  type Rect,
  type StyleInput,
  text,
  truncate,
  wrap,
} from "tui"
import { renderSemanticButton } from "../ui.ts"

export interface RenderedAction {
  elementId: string
  label: string
  action: string
  params: Record<string, unknown>
  rect: Rect
}

export interface GenUiRenderOptions {
  spec: Spec
  store: StateStore
  frame: Frame
  rect: Rect
  focusedButtonIndex?: number
  /** Invoke a rendered ActionButton. Without it buttons render disabled rather than pretending. */
  onAction?: (action: RenderedAction) => void
  /** Stable component-id namespace when several specs render in one frame. */
  idPrefix?: string
  /** Whether generated buttons participate in Tab focus (they remain clickable either way). */
  focusableActions?: boolean
  onMeasureOnly?: boolean
}

export interface GenUiRenderResult {
  usedRows: number
  actions: RenderedAction[]
}

function toneStyle(frame: Frame, tone?: string): StyleInput {
  switch (tone) {
    case "primary":
      return frame.theme.primary
    case "success":
      return frame.theme.success
    case "warning":
      return frame.theme.warning
    case "error":
      return frame.theme.destructive
    default:
      return frame.theme.border
  }
}

function statusPillStyle(frame: Frame, status: string): StyleInput {
  switch (status) {
    case "ok":
      return frame.theme.success
    case "warn":
      return frame.theme.warning
    case "error":
      return frame.theme.destructive
    default:
      return frame.theme.info
  }
}

function resolveElement(
  spec: Spec,
  key: string,
  store: StateStore,
): { type: string; props: Record<string, unknown>; children: string[] } | null {
  const el = spec.elements?.[key]
  if (!el) return null
  const stateModel = store.getSnapshot()
  const visCtx = { stateModel }
  if (el.visible !== undefined && !evaluateVisibility(el.visible, visCtx)) {
    return null
  }
  const props = resolveElementProps((el.props ?? {}) as Record<string, unknown>, visCtx)
  const children = Array.isArray(el.children) ? el.children : []
  return { type: el.type, props, children }
}

/** Measure exact height in rows needed by an element at a given column width. */
export function measureSpecNode(
  spec: Spec,
  key: string,
  columns: number,
  store: StateStore,
): number {
  if (columns <= 2) return 1
  const resolved = resolveElement(spec, key, store)
  if (!resolved) return 0
  const { type, props, children } = resolved

  switch (type) {
    case "Stack": {
      const dir = props.direction === "horizontal" ? "horizontal" : "vertical"
      const gap = typeof props.gap === "number" ? Math.max(0, props.gap) : 0
      if (children.length === 0) return 0
      if (dir === "horizontal") {
        const colW = Math.max(8, Math.floor((columns - gap * (children.length - 1)) / children.length))
        let maxH = 0
        for (const c of children) {
          maxH = Math.max(maxH, measureSpecNode(spec, c, colW, store))
        }
        return maxH
      }
      let total = 0
      children.forEach((c, idx) => {
        total += measureSpecNode(spec, c, columns, store)
        if (idx < children.length - 1) total += gap
      })
      return total
    }
    case "Panel": {
      const innerCols = Math.max(4, columns - 4)
      let innerRows = 0
      children.forEach((c, idx) => {
        innerRows += measureSpecNode(spec, c, innerCols, store)
        if (idx < children.length - 1) innerRows += 0
      })
      return Math.max(3, innerRows + 2)
    }
    case "MetricCard":
      return props.subtitle ? 3 : 2
    case "MeterBar":
      return 2
    case "Sparkline":
      return 3
    case "StatusBadge":
      return 1
    case "KeyValueList": {
      const items = Array.isArray(props.items) ? props.items : []
      return Math.max(1, items.length)
    }
    case "TableView": {
      const rows = Array.isArray(props.rows) ? props.rows : []
      return 2 + rows.length
    }
    case "CodeBlock": {
      const code = String(props.code ?? "")
      const lines = code.split("\n")
      let wrapped = 0
      for (const l of lines) {
        wrapped += Math.max(1, wrap(l, Math.max(6, columns - 4)).length)
      }
      return 2 + wrapped
    }
    case "AlertBanner": {
      const msg = String(props.message ?? "")
      const lines = wrap(msg, Math.max(8, columns - 4))
      return 2 + Math.max(1, lines.length)
    }
    case "ActionButton":
      return 1
    default:
      return 1
  }
}

interface RenderInteraction {
  onAction?: (action: RenderedAction) => void
  idPrefix: string
  focusableActions: boolean
}

function renderNode(
  spec: Spec,
  key: string,
  frame: Frame,
  rect: Rect,
  store: StateStore,
  actions: RenderedAction[],
  focusedButtonIndex: number,
  interaction: RenderInteraction,
): number {
  if (rect.columns <= 1 || rect.rows <= 0) return 0
  const resolved = resolveElement(spec, key, store)
  if (!resolved) return 0
  const { type, props, children } = resolved

  switch (type) {
    case "Stack": {
      const dir = props.direction === "horizontal" ? "horizontal" : "vertical"
      const gap = typeof props.gap === "number" ? Math.max(0, props.gap) : 0
      if (dir === "horizontal" && children.length > 0) {
        const totalGap = gap * (children.length - 1)
        const colW = Math.max(6, Math.floor((rect.columns - totalGap) / children.length))
        let maxUsed = 0
        for (let i = 0; i < children.length; i++) {
          const cx = rect.x + i * (colW + gap)
          if (cx >= rect.x + rect.columns) break
          const cw = i === children.length - 1 ? rect.x + rect.columns - cx : colW
          const used = renderNode(
            spec,
            children[i]!,
            frame,
            { x: cx, y: rect.y, columns: cw, rows: rect.rows },
            store,
            actions,
            focusedButtonIndex,
            interaction,
          )
          maxUsed = Math.max(maxUsed, used)
        }
        return maxUsed
      }
      let curY = rect.y
      for (let i = 0; i < children.length; i++) {
        const rem = rect.y + rect.rows - curY
        if (rem <= 0) break
        const used = renderNode(
          spec,
          children[i]!,
          frame,
          { x: rect.x, y: curY, columns: rect.columns, rows: rem },
          store,
          actions,
          focusedButtonIndex,
          interaction,
        )
        curY += used + (i < children.length - 1 ? gap : 0)
      }
      return Math.min(rect.rows, curY - rect.y)
    }

    case "Panel": {
      const needed = Math.min(rect.rows, measureSpecNode(spec, key, rect.columns, store))
      const boxRect: Rect = { x: rect.x, y: rect.y, columns: rect.columns, rows: Math.max(3, needed) }
      const borderStyleId = frame.styles.style(toneStyle(frame, props.tone as string | undefined))
      const titleStyleId = frame.styles.style({
        ...toneStyle(frame, props.tone as string | undefined),
        bold: true,
      })
      const inner = drawBox(frame.cells, boxRect, {
        border: "rounded",
        title: props.title ? ` ${String(props.title)} ` : undefined,
        style: borderStyleId,
        titleStyle: titleStyleId,
      })
      const padded: Rect = {
        x: inner.x + 1,
        y: inner.y,
        columns: Math.max(0, inner.columns - 2),
        rows: inner.rows,
      }
      let curY = padded.y
      for (const c of children) {
        const rem = padded.y + padded.rows - curY
        if (rem <= 0) break
        const used = renderNode(
          spec,
          c,
          frame,
          { x: padded.x, y: curY, columns: padded.columns, rows: rem },
          store,
          actions,
          focusedButtonIndex,
          interaction,
        )
        curY += used
      }
      return boxRect.rows
    }

    case "MetricCard": {
      const label = String(props.label ?? "")
      const value = String(props.value ?? "")
      const subtitle = props.subtitle ? String(props.subtitle) : ""
      text(frame, rect.x, rect.y, truncate(label, rect.columns), frame.theme.muted)
      if (rect.rows >= 2) {
        text(frame, rect.x, rect.y + 1, truncate(value, rect.columns), {
          ...toneStyle(frame, (props.tone as string | undefined) ?? "primary"),
          bold: true,
        })
      }
      if (subtitle && rect.rows >= 3) {
        text(frame, rect.x, rect.y + 2, truncate(subtitle, rect.columns), frame.theme.muted)
        return 3
      }
      return Math.min(rect.rows, 2)
    }

    case "MeterBar": {
      const label = String(props.label ?? "")
      const val = Number(props.value ?? 0)
      const max = Number(props.max ?? 1)
      const ratio = max > 0 ? Math.max(0, Math.min(1, val / max)) : 0
      const unit = props.unit ? String(props.unit) : ""
      const summary = `${val.toFixed(val >= 10 ? 1 : 2)}${unit}${max !== 1 ? ` / ${max.toFixed(max >= 10 ? 1 : 2)}${unit}` : ""}`
      text(frame, rect.x, rect.y, truncate(`${label}: ${summary}`, rect.columns), frame.theme.muted)
      if (rect.rows >= 2) {
        const tone = toneStyle(frame, (props.tone as string | undefined) ?? "primary")
        drawMeter(
          frame,
          { x: rect.x, y: rect.y + 1, columns: rect.columns, rows: 1 },
          ratio,
          { style: tone, track: frame.theme.muted },
        )
        return 2
      }
      return 1
    }

    case "Sparkline": {
      const label = String(props.label ?? "")
      const values = Array.isArray(props.values)
        ? props.values.map((v) => Number(v)).filter((v) => Number.isFinite(v))
        : []
      const last = values.length > 0 ? values[values.length - 1]! : 0
      const unit = props.unit ? ` ${String(props.unit)}` : ""
      text(
        frame,
        rect.x,
        rect.y,
        truncate(`${label} (${last.toFixed(1)}${unit})`, rect.columns),
        frame.theme.muted,
      )
      if (rect.rows >= 2 && values.length > 0) {
        const sparkRows = Math.min(2, rect.rows - 1)
        drawSparkline(
          frame,
          { x: rect.x, y: rect.y + 1, columns: rect.columns, rows: sparkRows },
          values,
          { style: frame.theme.primary },
        )
        return 1 + sparkRows
      }
      return 1
    }

    case "StatusBadge": {
      const label = String(props.label ?? "")
      const status = String(props.status ?? "info")
      const st = statusPillStyle(frame, status)
      text(frame, rect.x, rect.y, truncate(`● ${label}`, rect.columns), { ...st, bold: true })
      return 1
    }

    case "KeyValueList": {
      const items = Array.isArray(props.items)
        ? (props.items as Array<{ key?: unknown; value?: unknown }>)
        : []
      const keyW = Math.min(22, Math.max(10, Math.floor(rect.columns * 0.36)))
      let drawn = 0
      for (let i = 0; i < items.length && i < rect.rows; i++) {
        const item = items[i]
        const k = String(item?.key ?? "")
        const v = String(item?.value ?? "")
        text(frame, rect.x, rect.y + i, truncate(k, keyW), frame.theme.muted)
        text(
          frame,
          rect.x + keyW + 1,
          rect.y + i,
          truncate(v, Math.max(1, rect.columns - keyW - 1)),
          frame.theme.selected,
        )
        drawn++
      }
      return drawn
    }

    case "TableView": {
      const cols = Array.isArray(props.columns) ? props.columns.map(String) : []
      const rows = Array.isArray(props.rows)
        ? (props.rows as unknown[][]).map((r) => (Array.isArray(r) ? r.map(String) : []))
        : []
      const colCount = Math.max(1, cols.length)
      const colW = Math.max(6, Math.floor((rect.columns - (colCount - 1)) / colCount))
      cols.forEach((col, ci) => {
        text(frame, rect.x + ci * (colW + 1), rect.y, truncate(col, colW), {
          ...frame.theme.primary,
          bold: true,
        })
      })
      if (rect.rows >= 2) {
        text(frame, rect.x, rect.y + 1, "─".repeat(rect.columns), frame.theme.muted)
      }
      let drawn = Math.min(rect.rows, 2)
      for (let ri = 0; ri < rows.length && drawn < rect.rows; ri++) {
        const r = rows[ri]!
        for (let ci = 0; ci < cols.length; ci++) {
          text(
            frame,
            rect.x + ci * (colW + 1),
            rect.y + 2 + ri,
            truncate(r[ci] ?? "", colW),
            ri === 0 ? { ...frame.theme.success, bold: true } : undefined,
          )
        }
        drawn++
      }
      return drawn
    }

    case "CodeBlock": {
      const code = String(props.code ?? "")
      const wrapped: string[] = []
      for (const rawLine of code.split("\n")) {
        const pieces = wrap(rawLine, Math.max(6, rect.columns - 4))
        if (pieces.length === 0) wrapped.push("")
        else wrapped.push(...pieces)
      }
      const boxH = Math.max(3, Math.min(rect.rows, wrapped.length + 2))
      const inner = drawBox(frame.cells, { x: rect.x, y: rect.y, columns: rect.columns, rows: boxH }, {
        border: "single",
        title: props.title ? ` ${String(props.title)} ` : undefined,
        style: frame.styles.style(frame.theme.muted),
        titleStyle: frame.styles.style(frame.theme.info),
      })
      for (let i = 0; i < inner.rows && i < wrapped.length; i++) {
        text(
          frame,
          inner.x + 1,
          inner.y + i,
          truncate(wrapped[i] ?? "", Math.max(1, inner.columns - 2)),
          frame.theme.code,
        )
      }
      return boxH
    }

    case "AlertBanner": {
      const severity = String(props.severity ?? "info")
      const sevTone = severity === "error" ? "error" : severity === "warning" ? "warning" : severity === "success" ? "success" : "primary"
      const msg = String(props.message ?? "")
      const lines = wrap(msg, Math.max(8, rect.columns - 4))
      const boxH = Math.max(3, Math.min(rect.rows, lines.length + 2))
      const st = toneStyle(frame, sevTone)
      const inner = drawBox(frame.cells, { x: rect.x, y: rect.y, columns: rect.columns, rows: boxH }, {
        border: "rounded",
        title: ` ${String(props.title ?? severity.toUpperCase())} `,
        style: frame.styles.style(st),
        titleStyle: frame.styles.style({ ...st, bold: true }),
      })
      for (let i = 0; i < inner.rows && i < lines.length; i++) {
        text(frame, inner.x + 1, inner.y + i, truncate(lines[i] ?? "", Math.max(1, inner.columns - 2)))
      }
      return boxH
    }

    case "ActionButton": {
      const idx = actions.length
      const label = String(props.label ?? "Run")
      const focused = idx === focusedButtonIndex
      const tone = String(props.tone ?? "primary")
      const baseStyle: StyleInput = focused
        ? frame.theme.highlight
        : tone === "danger"
          ? { ...frame.theme.destructive, bold: true }
          : tone === "secondary"
            ? frame.theme.info
            : { ...frame.theme.primary, bold: true }
      const btnRect: Rect = {
        x: rect.x,
        y: rect.y,
        columns: Math.min(rect.columns, label.length + 4),
        rows: 1,
      }
      const action: RenderedAction = {
        elementId: key,
        label,
        action: String(props.action ?? ""),
        params: (props.params as Record<string, unknown> | undefined) ?? {},
        rect: btnRect,
      }
      /* A visible button is a real semantic button, not styled text: mouse presses,
       * Enter/Space when focused, and agent introspection all share this control. */
      renderSemanticButton(frame, btnRect, {
        id: `${interaction.idPrefix}-${key}`,
        label,
        style: baseStyle,
        disabled: !interaction.onAction,
        focusable: interaction.focusableActions,
        onPress: () => interaction.onAction?.(action),
      })
      actions.push(action)
      return 1
    }

    default:
      text(frame, rect.x, rect.y, truncate(`[${type}]`, rect.columns), frame.theme.muted)
      return 1
  }
}

export function renderGenUiSpec(options: GenUiRenderOptions): GenUiRenderResult {
  const { spec, store, frame, rect, focusedButtonIndex = -1 } = options
  const actions: RenderedAction[] = []
  if (!spec?.root || !spec.elements?.[spec.root] || rect.columns <= 1 || rect.rows <= 0) {
    return { usedRows: 0, actions }
  }
  const interaction: RenderInteraction = {
    onAction: options.onAction,
    idPrefix: options.idPrefix ?? `genui-${rect.x}-${rect.y}`,
    focusableActions: options.focusableActions ?? Boolean(options.onAction),
  }
  const usedRows = renderNode(spec, spec.root, frame, rect, store, actions, focusedButtonIndex, interaction)
  return { usedRows, actions }
}

/** Render a native @json-render/tui Spec inside any target Rect with tui@0.5 trapIds bridge. */
export function renderJsonRenderTuiSpec(
  frame: Frame,
  rect: Rect,
  spec: Spec,
  customComponents?: ComponentRegistry,
): void {
  if (!spec?.root || !spec.elements?.[spec.root] || rect.columns <= 1 || rect.rows <= 0) {
    return
  }
  const session = createSession({ spec })
  const subFrame = Object.assign(Object.create(frame) as Frame & { traps?: string[] }, {
    rect,
    traps: frame.trapIds ?? [],
  })
  renderSession(
    subFrame,
    session,
    customComponents ? { ...standardComponents, ...customComponents } : standardComponents,
  )
}

/** Stream adapter pairing @json-render/core's MixedStreamParser with Spec assembly. */
export interface GenUiStreamState {
  prose: string
  spec: Spec
  hasSpec: boolean
  patchCount: number
  parser: ReturnType<typeof createMixedStreamParser>
}

export function createGenUiStreamState(initialState: Record<string, unknown> = {}): GenUiStreamState {
  const spec: Spec = {
    root: "",
    elements: {},
    state: initialState,
  }
  const stateObj: GenUiStreamState = {
    prose: "",
    spec,
    hasSpec: false,
    patchCount: 0,
    parser: null as unknown as ReturnType<typeof createMixedStreamParser>,
  }
  stateObj.parser = createMixedStreamParser({
    onText: (chunk) => {
      stateObj.prose += chunk
    },
    onPatch: (patch) => {
      applySpecPatch(stateObj.spec, patch)
      stateObj.patchCount++
      if (stateObj.spec.root && Object.keys(stateObj.spec.elements).length > 0) {
        stateObj.hasSpec = true
      }
    },
  })
  return stateObj
}
