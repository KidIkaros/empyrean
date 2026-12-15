/**
 * Unified keyboard action registry — the single source of truth for what keys do.
 *
 * Replaces the old two-system design (a declarative keymap that drove the footer
 * plus an ad-hoc `if (ch === "x")` chain that drove actual behavior), in which the
 * footer could lie by omission because it described a different system than the one
 * executing keys.
 *
 * Design principles (informed by review against k9s/lazygit/htop conventions):
 *  - One registry drives BOTH dispatch and footer rendering. The footer cannot lie
 *    because it is rendered from the same table that executes.
 *  - Actions carry `when` predicates keyed on runtime state, and labels may be
 *    functions of state — so "s" can mean start when the model is stopped and be
 *    absent (or mean stop, labeled as such) when it is running.
 *  - Enter is never destructive. Dangerous actions use a two-step confirm: first
 *    press arms it (with a visible prompt), second press of the same key executes,
 *    any other key cancels. No shift-letter secret handshakes.
 *  - Esc is handled by the layered-close logic in the app shell, not here.
 */

export interface KeyLike {
  name: string
  text: string
  ctrl: boolean
  alt: boolean
  shift: boolean
  alone?: boolean
}

/** Mirror of tui's matchesShortcut, kept local so the registry is testable standalone. */
export function matchShortcut(item: KeyLike, shortcut: string): boolean {
  const parts = shortcut.toLowerCase().split("+")
  const name = parts[parts.length - 1]
  const wants = (m: string) => parts.includes(m)
  if (wants("ctrl") !== item.ctrl || wants("alt") !== item.alt || wants("shift") !== item.shift) {
    return false
  }
  if (item.name !== "char") {
    return item.name === name
  }
  /* bare character keys must not fire mid-paste or as part of a composed sequence */
  if (!wants("ctrl") && !wants("alt") && item.alone === false) return false
  return item.text === " " ? name === "space" : item.text.toLowerCase() === name
}

export interface Action<C> {
  id: string
  keys: string[]
  /** scope or scopes this action lives in, e.g. "models", "hub:fit", or "global" for all */
  scope: string | string[]
  /** runtime-state availability — drives both dispatch and footer visibility */
  when?: (ctx: C) => boolean
  /** footer label; a function makes it state-aware (e.g. start vs stop) */
  label: string | ((ctx: C) => string)
  /** dangerous actions arm a two-step confirm instead of executing on first press */
  danger?: {
    confirm: string | ((ctx: C) => string)
  }
  /** footer real-estate priority: higher survives width truncation. Secondary cyclers
   * documented inside their own dialogs belong low; the view's primary action high. */
  footerPriority?: number
  run: (ctx: C) => void
}

export interface DispatchResult {
  handled: boolean
  /** set when a danger confirm was just armed — the app should surface it (status blip) */
  confirmPrompt?: string
  /** set when a keystroke cancelled a pending confirm */
  cancelled?: boolean
  /** id of the action that ran or was armed */
  actionId?: string
}

export interface FooterItem {
  id: string
  key: string
  label: string
  danger: boolean
  priority: number
}

const CONFIRM_TIMEOUT_MS = 3500

export class ActionRegistry<C> {
  private actions: Action<C>[] = []
  private pending: { actionId: string; expiresAt: number } | null = null

  registerAll(actions: Action<C>[]): this {
    for (const a of actions) this.actions.push(a)
    return this
  }

  private scopeMatches(actionScope: string | string[], scope: string): boolean {
    const list = Array.isArray(actionScope) ? actionScope : [actionScope]
    return list.includes("global") || list.includes(scope)
  }

  private resolve(text: string | ((ctx: C) => string), ctx: C): string {
    return typeof text === "function" ? text(ctx) : text
  }

  /** The action that would fire for this key in this scope right now, if any. */
  match(key: KeyLike, scope: string, ctx: C): Action<C> | null {
    for (const a of this.actions) {
      if (!this.scopeMatches(a.scope, scope)) continue
      if (a.when && !a.when(ctx)) continue
      if (a.keys.some((k) => matchShortcut(key, k))) return a
    }
    return null
  }

  dispatch(key: KeyLike, scope: string, ctx: C, now = Date.now()): DispatchResult {
    const action = this.match(key, scope, ctx)

    if (this.pending) {
      if (now > this.pending.expiresAt) {
        this.pending = null
      } else if (action && action.id === this.pending.actionId) {
        /* second press of the same danger key: execute */
        this.pending = null
        action.run(ctx)
        return { handled: true, actionId: action.id }
      } else if (key.name !== "shift") {
        /* any other key cancels the armed confirm and then falls through normally */
        this.pending = null
        if (!action) return { handled: true, cancelled: true }
      }
    }

    if (!action) return { handled: false }

    if (action.danger) {
      this.pending = { actionId: action.id, expiresAt: now + CONFIRM_TIMEOUT_MS }
      return { handled: true, confirmPrompt: this.resolve(action.danger.confirm, ctx), actionId: action.id }
    }
    action.run(ctx)
    return { handled: true, actionId: action.id }
  }

  /** Confirm prompt currently armed, if any (for rendering a persistent indicator). */
  pendingConfirm(ctx: C, now = Date.now()): string | null {
    if (!this.pending) return null
    if (now > this.pending.expiresAt) {
      this.pending = null
      return null
    }
    const action = this.actions.find((a) => a.id === this.pending!.actionId)
    return action?.danger ? this.resolve(action.danger.confirm, ctx) : null
  }

  cancelPending(): void {
    this.pending = null
  }

  /** Footer entries for the scope — visible actions only, labels resolved against live state. */
  footer(scope: string, ctx: C): FooterItem[] {
    const out: FooterItem[] = []
    const seen = new Set<string>()
    for (const a of this.actions) {
      if (!this.scopeMatches(a.scope, scope)) continue
      if (a.when && !a.when(ctx)) continue
      if (seen.has(a.id)) continue
      seen.add(a.id)
      out.push({ id: a.id, key: a.keys[0]!, label: this.resolve(a.label, ctx), danger: Boolean(a.danger), priority: a.footerPriority ?? 0 })
    }
    return out
  }
}
