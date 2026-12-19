/* The keyring management subview: explicit keys for explicit people, minted server-side.
 *
 * This surface replaces the impromptu generation the access page once did (a locally
 * invented 64-bit string written into config). Keys are born in the fleet's keyring —
 * 256 bits of server entropy, digested at rest, shown here exactly once. Everything the
 * operator sees is the truth of the ring: scope, use, and the refusal messages of the
 * invariants, never a client-side fiction. */

import { Dialog, drawBox, type Frame, Input, Listbox, type Rect, ScrollArea, split, text, truncate } from "tui"
import { resolveRadianceApiKey, type RadTuiUserConfig } from "../config.ts"
import {
  listKeys,
  mintKey,
  outcomeLine,
  revokeKey,
  rotateKey,
  type KeyInfo,
  type KeyScope,
} from "../fleetkeys.ts"
import { renderSemanticButtonRow, shouldActivateListValue } from "../ui.ts"

export interface KeyringState {
  keys: KeyInfo[]
  /* null before the first load completes — the difference between "no keys" and "don't know yet" */
  loaded: boolean
  loading: boolean
  errorLine: string
  selectedName: string
  notice: string
  mintOpen: boolean
  mintName: string
  mintScope: KeyScope
  /* The plaintext of the most recent mint/rotate. Shown once, copyable until dismissed —
   * the server cannot show it again, and neither can we once it leaves this box. */
  shownOnce: { name: string; plaintext: string } | null
  busy: boolean
  /* Generation of the latest list request: a stale read in flight when a mutation lands
   * must never overwrite the fresher truth the mutation's own chained refresh brings. */
  refreshSeq: number
}

export function createInitialKeyringState(): KeyringState {
  return {
    keys: [],
    loaded: false,
    loading: false,
    errorLine: "",
    selectedName: "",
    notice: "",
    mintOpen: false,
    mintName: "",
    mintScope: "service",
    shownOnce: null,
    busy: false,
    refreshSeq: 0,
  }
}

/* Every async action follows the same shape: set busy, call the fleet, land the outcome
 * in state, redraw. `refresh` is the redraw callback the app shell supplies. */
async function run<T>(
  st: KeyringState,
  refresh: () => void,
  work: Promise<T>,
  land: (outcome: T) => void,
): Promise<void> {
  if (st.busy) return
  st.busy = true
  refresh()
  const outcome = await work
  /* busy releases BEFORE land: a mutation's completion chains a list refresh, and that
   * chained run must not be swallowed by the busy guard of the operation spawning it —
   * they are one logical sequence, not concurrent work. */
  st.busy = false
  land(outcome)
  refresh()
}

/* The credential a keyring call presents: the configured key first, but the just-minted
 * plaintext when nothing is configured yet. That fallback is not a cheat — the TUI holds
 * the plaintext legitimately in the shown-once box, and without it the bootstrap flow
 * would 401-dark the list the instant the first key closes the gate. */
function presentedKey(st: KeyringState, cfg: RadTuiUserConfig): string {
  /* The same resolution chain every other consumer follows — explicit config, process env,
   * fleet.env — so a key rotated in fleet.env propagates here exactly as it does for
   * radcore. The shown-once plaintext is only the bootstrap fallback, when nothing resolves
   * anywhere and the just-minted key is all the TUI holds. */
  return resolveRadianceApiKey(cfg.apiKey) || st.shownOnce?.plaintext || ""
}

export function refreshKeys(st: KeyringState, cfg: RadTuiUserConfig, refresh: () => void): void {
  /* Reads do not take the mutation serializer: the initial load must never block a mint,
   * and a lost read costs nothing — the next refresh (or the mutation's chained one)
   * brings the truth. The generation counter does the real concurrency work: only the
   * latest request may land. */
  st.refreshSeq += 1
  const seq = st.refreshSeq
  st.loading = true
  refresh()
  void listKeys(cfg.port, presentedKey(st, cfg)).then((outcome) => {
    st.loading = false
    if (seq !== st.refreshSeq) return /* a newer question is already asked — this answer is history */
    if (outcome.kind === "ok") {
      st.keys = outcome.value
      st.loaded = true
      st.errorLine = ""
      if (st.selectedName && !st.keys.some((k) => k.name === st.selectedName)) st.selectedName = ""
    } else {
      st.errorLine = outcomeLine(outcome)
      /* unauthorized/forbidden still means the ring exists — but its contents stay unknown */
      st.loaded = outcome.kind !== "unavailable" && outcome.kind !== "pre-keyring"
    }
    refresh()
  })
}

export function mintKeyAction(st: KeyringState, cfg: RadTuiUserConfig, refresh: () => void): void {
  const name = st.mintName.trim()
  if (!name) {
    st.notice = "name the key — who or what will hold it"
    refresh()
    return
  }
  const scope = st.mintScope
  st.mintOpen = false
  void run(st, refresh, mintKey(cfg.port, presentedKey(st, cfg), name, scope), (outcome) => {
    if (outcome.kind === "ok") {
      st.shownOnce = { name: outcome.value.info.name, plaintext: outcome.value.plaintext }
      st.notice = `${outcome.value.info.name} minted (${outcome.value.info.scope}) — the key is shown once, copy it now`
      st.mintName = ""
      refreshKeys(st, cfg, refresh)
    } else {
      st.errorLine = outcomeLine(outcome)
    }
  })
}

export function rotateKeyAction(st: KeyringState, cfg: RadTuiUserConfig, refresh: () => void): void {
  const name = st.selectedName
  if (!name) return
  void run(st, refresh, rotateKey(cfg.port, presentedKey(st, cfg), name), (outcome) => {
    if (outcome.kind === "ok") {
      st.shownOnce = { name: outcome.value.info.name, plaintext: outcome.value.plaintext }
      st.notice = `${name} rotated — the old material is dead; the new key is shown once`
      refreshKeys(st, cfg, refresh)
    } else {
      st.errorLine = outcomeLine(outcome)
    }
  })
}

export function revokeKeyAction(st: KeyringState, cfg: RadTuiUserConfig, refresh: () => void): void {
  const name = st.selectedName
  if (!name) return
  void run(st, refresh, revokeKey(cfg.port, presentedKey(st, cfg), name), (outcome) => {
    if (outcome.kind === "ok") {
      st.notice = `${name} revoked`
      if (st.shownOnce?.name === name) st.shownOnce = null
      st.selectedName = ""
      refreshKeys(st, cfg, refresh)
    } else {
      /* The invariants' refusals land here — their messages are the remedy, shown whole. */
      st.errorLine = outcomeLine(outcome)
    }
  })
}

/* Adopt the shown-once plaintext as the key the TUI itself presents: written into the user
 * config here and flushed to disk through the caller-supplied persist — the window where the
 * key exists only in memory stays as short as the operator's patience for it. */
export function useKeyAsMine(
  st: KeyringState,
  cfg: RadTuiUserConfig,
  persist: () => void,
): string {
  if (!st.shownOnce) return ""
  cfg.apiKey = st.shownOnce.plaintext
  persist()
  return st.shownOnce.plaintext
}

function fmtTime(unix: number): string {
  if (!unix) return "never"
  const d = new Date(unix * 1000)
  return d.toISOString().slice(0, 16).replace("T", " ")
}

export function renderKeyringView(
  frame: Frame,
  rect: Rect,
  st: KeyringState,
  cfg: RadTuiUserConfig,
  ui?: {
    onAction?: (id: string) => boolean
    onDialogKey?: (key: { name: string; ctrl?: boolean }) => boolean
  },
): void {
  const [listRect, bottomRect] = split(rect, "rows", [-1, 9], 1)

  if (listRect) {
    const inner = drawBox(frame.cells, listRect, {
      border: "rounded",
      title: " Fleet Keys — minted server-side, scoped, shown once ",
      style: frame.styles.style(frame.theme.border),
      titleStyle: frame.styles.style({ ...frame.theme.info, bold: true }),
    })
    const w = Math.max(16, inner.columns - 2)
    let y = inner.y

    if (!st.loaded && st.loading) {
      text(frame, inner.x + 1, y++, "asking the fleet…", frame.theme.muted)
    } else if (st.errorLine) {
      text(frame, inner.x + 1, y++, truncate(st.errorLine, w * 3), frame.theme.warning)
      y += Math.min(3, Math.ceil(st.errorLine.length / w))
    }

    if (st.loaded && st.keys.length === 0 && !st.errorLine) {
      text(frame, inner.x + 1, y++, "the ring is empty — this fleet has no keys yet", frame.theme.warning)
      text(
        frame,
        inner.x + 1,
        y++,
        truncate("mint the operator key first: [m]int, scope operator. The gate closes the moment it exists.", w),
        frame.theme.muted,
      )
      y++
    }

    const rows = st.keys.map((k) => ({
      value: k.name,
      label: `${k.name.padEnd(22).slice(0, 22)} ${k.scope.padEnd(9)} used ${fmtTime(k.last_used)}`,
    }))
    if (rows.length > 0) {
      Listbox.Root(
        frame,
        {
          typeahead: false,
          id: "keyring-list",
          label: "Fleet keys",
          activation: "manual",
          items: rows,
          highlighted: st.selectedName,
          value: st.selectedName,
          onHighlight: (val) => {
            st.selectedName = val
          },
          onValueChange: (val, details) => {
            if (shouldActivateListValue(st, val, details)) st.selectedName = val
          },
        },
        (root) =>
          Listbox.Content(root, {
            x: inner.x + 1,
            y,
            columns: Math.max(1, inner.columns - 2),
            rows: Math.max(1, inner.rows - (y - inner.y)),
          }),
      )
    }
  }

  if (bottomRect) {
    const [detailRect, noticeRect] = split(bottomRect, "rows", [5, -1], 1)
    if (detailRect) {
      const inner = drawBox(frame.cells, detailRect, {
        border: "rounded",
        title: st.shownOnce ? " New key — shown once " : " Key detail ",
        style: frame.styles.style(st.shownOnce ? frame.theme.warning : frame.theme.border),
      })
      const w = Math.max(16, inner.columns - 2)
      let y = inner.y
      if (st.shownOnce) {
        text(frame, inner.x + 1, y++, truncate(`${st.shownOnce.name}: ${st.shownOnce.plaintext}`, w), frame.theme.success)
        text(
          frame,
          inner.x + 1,
          y++,
          truncate("this is the only time the plaintext exists anywhere — copy it now ([y]), or make it the TUI's own key ([u])", w),
          frame.theme.warning,
        )
      } else if (st.selectedName) {
        const sel = st.keys.find((k) => k.name === st.selectedName)
        if (sel) {
          text(frame, inner.x + 1, y++, truncate(`${sel.name} — ${sel.scope} scope · minted ${fmtTime(sel.created)}`, w), frame.theme.info)
          const mine = cfg.apiKey ? "the TUI presents its configured key" : "the TUI has no key configured"
          text(frame, inner.x + 1, y++, truncate(`[r]otate replaces material atomically · [x] revoke (two-step) · ${mine}`, w), frame.theme.muted)
        }
      } else {
        text(frame, inner.x + 1, y, truncate("select a key — or [m]int one. plaintext never leaves this surface after creation.", w), frame.theme.muted)
      }
    }
    if (noticeRect) {
      const inner = drawBox(frame.cells, noticeRect, {
        border: "rounded",
        title: " Notes ",
        style: frame.styles.style(frame.theme.border),
      })
      let y = inner.y
      const lines: Array<[string, unknown]> = []
      if (st.notice) lines.push([st.notice, frame.theme.info])
      if (st.busy) lines.push(["working…", frame.theme.muted])
      lines.push(
        ["scopes: operator = full access · service = inference only", frame.theme.muted],
        ["the ring never empties; the last operator key never leaves — create-then-revoke", frame.theme.muted],
      )
      for (const [line, style] of lines.slice(0, Math.max(1, inner.rows))) {
        text(frame, inner.x + 1, y++, truncate(line as string, Math.max(16, inner.columns - 2)), style as never)
      }
    }
  }

  if (st.mintOpen) {
    Dialog.Root(
      frame,
      {
        id: "keyring-mint-dialog",
        title: " Mint a key ",
        open: st.mintOpen,
        dismissible: true,
        onOpenChange: (open) => {
          if (!open) st.mintOpen = false
        },
        keys: (key) => {
          if (key.name === "escape") {
            st.mintOpen = false
            return true
          }
          /* trapped non-text keys forward into the registry, per the shell invariant —
           * letters belong to the name input as text, ctrl chords are actions */
          if (key.ctrl) return ui?.onDialogKey?.(key) ?? false
          return false
        },
      },
      (dlg) =>
        Dialog.Content(
          dlg,
          {
            x: Math.max(3, Math.floor((frame.rect.columns - 66) / 2)),
            y: Math.max(3, Math.floor((frame.rect.rows - 10) / 2)),
            columns: Math.min(66, frame.rect.columns - 6),
            rows: 10,
          },
          (part) => {
            const pr = part.rect
            text(frame, pr.x + 1, pr.y, "Name — who or what holds this key (laptop, ci-runner, hermes):", frame.theme.info)
            Input.Root(
              frame,
              {
                id: "keyring-mint-input",
                label: "Key name",
                value: st.mintName,
                placeholder: "laptop",
                onValueChange: (v) => {
                  st.mintName = v
                },
                onSubmit: () => ui?.onAction?.("keyring-mint-go"),
              },
              (root) => Input.Field(root, { x: pr.x + 1, y: pr.y + 1, columns: Math.max(12, pr.columns - 2), rows: 1 }),
            )
            text(
              frame,
              pr.x + 1,
              pr.y + 3,
              `scope: ${st.mintScope === "operator" ? "[operator] service" : "operator [service]"} — ctrl+s toggles`,
              frame.theme.info,
            )
            text(
              frame,
              pr.x + 1,
              pr.y + 4,
              st.mintScope === "operator"
                ? "operator: full access — keys, admin, inference. hold it like root."
                : "service: inference only — it can never administer, however it leaks.",
              frame.theme.muted,
            )
            renderSemanticButtonRow(
              frame,
              { x: pr.x + 1, y: pr.y + 6, columns: Math.max(10, pr.columns - 2), rows: 1 },
              [
                { id: "keyring-mint-scope", label: `scope: ${st.mintScope}`, onPress: () => ui?.onAction?.("keyring-toggle-scope") },
                { id: "keyring-mint-go", label: "Mint", onPress: () => ui?.onAction?.("keyring-mint-go") },
                { id: "keyring-mint-cancel", label: "Cancel", onPress: () => ui?.onAction?.("keyring-mint-cancel") },
              ],
              { compact: false, gap: 1 },
            )
          },
        ),
    )
  }
}
