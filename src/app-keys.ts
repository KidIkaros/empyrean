/* The key handler: mouse-report guard, the global chords (ctrl+c/ctrl+k), the modal layers'
 * key absorption, and the final dispatch into the registry — extracted verbatim from
 * createRadTuiApp. The invariant this module physically embodies: after the guards, keys
 * reach NOTHING but registry.dispatch — no view-level key handling exists anywhere. */
import { type Key, matchesShortcut } from "tui"
import type { RadTuiAppContext } from "./context.ts"
import { getActiveWorkspaceTab } from "./context.ts"
import type { RadTuiHooks } from "./app-actions.ts"

type Actions = ReturnType<typeof import("./app-actions.ts").createAppActions>
type Shell = ReturnType<typeof import("./app-registry.ts").createAppRegistry>

export function createKeyHandler(
  ctx: RadTuiAppContext,
  actions: Actions,
  shell: Shell,
  hooks: RadTuiHooks | undefined,
): (key: Key) => boolean {
  const {
    notify,
    isTypingInInput,
    currentScope,
    closeInnermost,
  } = actions

  const { registry } = shell

  return (key: Key): boolean => {
    /* Mouse reports that no semantic component consumed must never enter the keyboard
     * action registry: no action matches them, but the danger-confirm "any other key
     * cancels" rule would treat a click's release event as a cancellation — silently
     * disarming a confirm the user was clicking to complete. Mouse activation belongs
     * to semantic components; cancellation for mouse users is the explicit cancel button. */
    if ((key as { mouse?: unknown }).mouse !== undefined) return false

    if (matchesShortcut(key, "ctrl+c")) {
      hooks?.stop?.()
      return true
    }

    if (matchesShortcut(key, "ctrl+k")) {
      ctx.helpOpen = false
      ctx.palette.open = !ctx.palette.open
      if (ctx.palette.open) {
        ctx.palette.query = ""
        ctx.palette.selectedIndex = 0
      }
      return true
    }

    if (ctx.palette.open) {
      return false
    }

    if (ctx.network.vallumPeerInputOpen) {
      return false
    }

    if (ctx.helpOpen) {
      if (key.name === "escape" || (key.name === "char" && key.text === "?")) {
        ctx.helpOpen = false
        return true
      }
      return false
    }

    const activeTab = getActiveWorkspaceTab(ctx.screen)

    /* Esc: close the innermost open thing only — never switch tabs, never destroy state.
     * An armed danger confirm is the innermost thing of all. At top level, a small blip:
     * silence reads as a hang. */
    if (key.name === "escape") {
      if (registry.pendingConfirm(ctx) !== null) {
        registry.cancelPending()
        notify("cancelled")
        return true
      }
      if (closeInnermost(activeTab)) return true
      notify("nothing to close")
      return true
    }

    /* bare letters/digits typed into an input must never fire actions — they are text.
     * ctrl/alt-modified keys and non-character keys (enter, esc) are not text and pass. */
    const bareChar = key.name === "char" && !key.ctrl && !key.alt
    if (bareChar && isTypingInInput()) return false

    const result = registry.dispatch(key, currentScope(), ctx)
    if (result.confirmPrompt) notify(result.confirmPrompt)
    return result.handled
  }
}
