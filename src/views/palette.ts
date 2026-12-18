import { Button, createFilter, Dialog, drawMatches, type Frame, Input, matchesShortcut, text, truncate } from "tui"

export interface PaletteAction {
  id: string
  label: string
  category: string
  shortcut?: string
  /** destructive actions carry the confirm prompt instead of executing blind —
   * the palette must not bypass the two-step semantics keys get */
  danger?: string
  run: () => void
}

export interface PaletteState {
  open: boolean
  query: string
  selectedIndex: number
}

export function createInitialPaletteState(): PaletteState {
  return {
    open: false,
    query: "",
    selectedIndex: 0,
  }
}

export function getFilteredPaletteActions(
  actions: readonly PaletteAction[],
  query: string,
): PaletteAction[] {
  const q = query.trim()
  if (!q) return [...actions]
  const filter = createFilter()
  const lines = actions.map((a) => `${a.category}: ${a.label} ${a.shortcut ?? ""}`)
  filter.update(lines, q, 50)
  const matched: PaletteAction[] = []
  for (let i = 0; i < filter.count; i++) {
    const idx = filter.at(i)
    const item = actions[idx]
    if (item) matched.push(item)
  }
  return matched
}

export function renderCommandPalette(
  frame: Frame,
  st: PaletteState,
  actions: readonly PaletteAction[],
  onClose: () => void,
  onDanger?: (action: PaletteAction) => void,
): void {
  if (!st.open) return

  const matches = getFilteredPaletteActions(actions, st.query)
  if (matches.length === 0) {
    st.selectedIndex = 0
  } else if (st.selectedIndex >= matches.length) {
    st.selectedIndex = matches.length - 1
  } else if (st.selectedIndex < 0) {
    st.selectedIndex = 0
  }

  const width = Math.min(72, Math.max(44, frame.rect.columns - 8))
  const height = Math.min(18, Math.max(10, frame.rect.rows - 6))
  const dialogRect = {
    x: Math.max(2, Math.floor((frame.rect.columns - width) / 2)),
    y: Math.max(2, Math.floor((frame.rect.rows - height) / 2)),
    columns: width,
    rows: height,
  }

  const chooseAction = (action: PaletteAction | undefined) => {
    if (!action) return
    onClose()
    if (action.danger) {
      onDanger?.(action)
    } else {
      action.run()
    }
  }

  Dialog.Root(
    frame,
    {
      id: "command-palette-dialog",
      title: " Command Palette (Ctrl+K) ",
      open: st.open,
      dismissible: true,
      onOpenChange: (open) => {
        if (!open) onClose()
      },
      keys: (key) => {
        if (key.name === "escape" || matchesShortcut(key, "ctrl+k")) {
          onClose()
          return true
        }
        if (key.name === "down") {
          if (matches.length > 0) {
            st.selectedIndex = (st.selectedIndex + 1) % matches.length
          }
          return true
        }
        if (key.name === "up") {
          if (matches.length > 0) {
            st.selectedIndex = (st.selectedIndex - 1 + matches.length) % matches.length
          }
          return true
        }
        if (key.name === "enter") {
          chooseAction(matches[st.selectedIndex] ?? matches[0])
          return true
        }
        return false
      },
    },
    (dlg) =>
      Dialog.Content(dlg, dialogRect, (part) => {
        const r = part.rect
        text(frame, r.x + 1, r.y, ">", frame.theme.primary)
        Input.Root(
          frame,
          {
            id: "command-palette-input",
            label: "Command search",
            value: st.query,
            placeholder: "Type command (tab, start, lan, vallum, test, rescan)...",
            onValueChange: (val) => {
              st.query = val
              st.selectedIndex = 0
            },
            onSubmit: () => {
              chooseAction(matches[st.selectedIndex] ?? matches[0])
            },
          },
          (root) =>
            Input.Field(root, {
              x: r.x + 3,
              y: r.y,
              columns: Math.max(10, r.columns - 4),
              rows: 1,
            }),
        )

        const listY = r.y + 2
        const maxRows = Math.max(1, r.rows - 4)
        if (matches.length === 0) {
          text(frame, r.x + 1, listY, "No matching command. Press Esc to close.", frame.theme.warning)
        } else {
          const startIdx = Math.max(0, Math.min(st.selectedIndex - Math.floor(maxRows / 2), matches.length - maxRows))
          for (let i = 0; i < maxRows; i++) {
            const idx = startIdx + i
            const action = matches[idx]
            if (!action) break
            const selected = idx === st.selectedIndex
            const rowRect = { x: r.x + 1, y: listY + i, columns: Math.max(1, r.columns - 2), rows: 1 }
            Button.Root(
              frame,
              {
                id: `palette-action-${action.id}`,
                label: action.label,
                focusable: false,
                onPress: () => chooseAction(action),
              },
              (root) =>
                Button.Content(root, rowRect, () => {
                  const prefix = selected ? "▶ " : "  "
                  const shortcut = action.shortcut ? `[${action.shortcut}]` : ""
                  const rowTextStr = `${prefix}[${action.category}] ${action.label}`
                  const avail = Math.max(8, r.columns - 2 - (shortcut ? shortcut.length + 2 : 0))
                  const clipped = truncate(rowTextStr, avail)
                  drawMatches(
                    frame,
                    rowRect.x,
                    rowRect.y,
                    clipped,
                    st.query,
                    selected ? frame.theme.highlight : frame.theme.selected,
                    undefined,
                    frame.theme.primary,
                  )
                  if (shortcut && r.columns > shortcut.length + 6) {
                    text(
                      frame,
                      r.x + r.columns - shortcut.length - 1,
                      rowRect.y,
                      shortcut,
                      selected ? frame.theme.primary : frame.theme.muted,
                    )
                  }
                }),
            )
          }
        }

        if (r.rows >= 4) {
          text(
            frame,
            r.x + 1,
            r.y + r.rows - 1,
            truncate("↑/↓ Move · Enter/Click Run · Esc Close · Type to fuzzy-filter", r.columns - 2),
            frame.theme.muted,
          )
        }
      }),
  )
}
