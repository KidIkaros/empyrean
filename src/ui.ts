import { Button, type ChangeDetails, type Frame, type Rect, type StyleInput, text, truncate, widthOf } from "tui"

/**
 * Semantic mouse/keyboard interaction helpers.
 *
 * The framework intentionally gives list rows the same `onValueChange` path for Enter
 * and mouse presses. Radiance rows often represent expensive actions (start/download/
 * convert), so a data-row click must mean "select"; a quick second click means "open".
 * Buttons, tabs and command-palette rows remain single-click activation because their
 * semantic role is already an action rather than a selectable datum.
 */

const DOUBLE_CLICK_MS = 550
const lastClicks = new WeakMap<object, { key: string; at: number }>()

/** True when a list/table value-change should activate. Keyboard/programmatic activation
 * is immediate; mouse selection requires a quick second press on the same row. */
/* One cycling primitive for every cycle-through-order control (filter/sort/mode pickers):
 * the pattern existed in five copies across hub and settings before extraction (dryer,
 * 2026-12-18). Index wraparound is the whole semantics. */
export function cycleInOrder<T>(order: readonly T[], current: T): T {
  return order[(order.indexOf(current) + 1) % order.length]!
}

export function shouldActivateListValue(scope: object, value: string, details?: ChangeDetails): boolean {
  if (!details || details.source !== "mouse") return true
  const now = Date.now()
  const last = lastClicks.get(scope)
  if (last && last.key === value && now - last.at <= DOUBLE_CLICK_MS) {
    lastClicks.delete(scope)
    return true
  }
  lastClicks.set(scope, { key: value, at: now })
  return false
}

export interface SemanticButtonOptions {
  id: string
  label: string
  onPress: () => void
  disabled?: boolean
  /** Keyboard-focusable controls cost Tab stops; mouse-first shortcuts default false. */
  focusable?: boolean
  style?: StyleInput
  /** Compact buttons draw exactly their label, underlined, without bracket/padding chrome. */
  compact?: boolean
  /** Agents normally should see semantic controls; hidden is for purely decorative duplicates. */
  agent?: "secret" | "hidden"
}

/** Draw one real framework Button: click/Enter/Space handling and agent semantics included. */
export function renderSemanticButton(frame: Frame, rect: Rect, options: SemanticButtonOptions): void {
  if (rect.columns <= 0 || rect.rows <= 0) return
  Button.Root(
    frame,
    {
      id: options.id,
      label: options.label,
      disabled: options.disabled,
      focusable: options.focusable ?? false,
      agent: options.agent,
      glyphs: options.compact ? { buttonStart: "", buttonEnd: "" } : undefined,
      spacing: options.compact ? { padding: 0 } : undefined,
      style: options.compact
        ? { underline: true, ...(options.style ?? frame.theme.info) }
        : options.style,
      onPress: () => options.onPress(),
    },
    (root) => Button.Content(root, rect),
  )
}

export interface ButtonRowItem {
  id: string
  label: string
  onPress: () => void
  disabled?: boolean
  active?: boolean
  style?: StyleInput
}

/** Render adjacent semantic buttons. Compact mode is for dense control strips and footers. */
export function renderSemanticButtonRow(
  frame: Frame,
  rect: Rect,
  items: readonly ButtonRowItem[],
  options: { compact?: boolean; gap?: number; focusable?: boolean } = {},
): number {
  const gap = options.gap ?? 1
  let x = rect.x
  const end = rect.x + rect.columns
  for (const item of items) {
    const chrome = options.compact ? 0 : 4
    const width = Math.min(widthOf(item.label) + chrome, end - x)
    if (width < Math.max(3, chrome + 1)) break
    const style = item.style ?? (item.active ? { ...frame.theme.primary, bold: true, underline: true } : undefined)
    renderSemanticButton(
      frame,
      { x, y: rect.y, columns: width, rows: 1 },
      {
        id: item.id,
        label: item.label,
        onPress: item.onPress,
        disabled: item.disabled,
        focusable: options.focusable,
        compact: options.compact,
        style,
      },
    )
    x += width + gap
    if (x >= end) break
  }
  return x
}

/** Explanatory muted text beside a button row, clipped to whatever room remains. */
export function renderButtonRowSuffix(frame: Frame, x: number, y: number, endX: number, value: string): void {
  if (endX - x <= 1 || !value) return
  text(frame, x, y, truncate(value, endX - x), frame.theme.muted)
}
