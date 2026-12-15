import { type Frame, type Rect, split, text, truncate } from "tui"
import { type RadTuiUserConfig } from "../config.ts"
import { type ConvertState, renderConvertView } from "./convert.ts"
import { type DownloadState, renderDownloadView } from "./download.ts"

export type HubMode = "convert" | "hf"

export interface HubState {
  mode: HubMode
}

export function createInitialHubState(defaultMode: HubMode = "convert"): HubState {
  return { mode: defaultMode }
}

export function renderHubView(
  frame: Frame,
  rect: Rect,
  hub: HubState,
  convertState: ConvertState,
  downloadState: DownloadState,
  cfg: RadTuiUserConfig,
  handlers: {
    onSelectConvertSource: (id: string) => void
    onSelectConvertRecipe: (name: string) => void
    onEnterConvertStep3: () => void
    onIncompatibleBlocked: (reason: string) => void
    onInspectHfRepo: (repoId: string) => void
    onStartHfDownload: () => void
    onRedraw: () => void
  },
): void {
  const [barRect, bodyRect] = split(rect, "rows", [1, -1], 0)
  if (barRect) {
    const convBadge = hub.mode === "convert" ? "[● Local Convert (.rad)]" : "[ Local Convert (.rad) ]"
    const hfBadge = hub.mode === "hf" ? "[● Hugging Face Hub (hf)]" : "[ Hugging Face Hub (hf) ]"
    text(
      frame,
      barRect.x + 1,
      barRect.y,
      truncate(`Hub & Convert:  ${convBadge}   ${hfBadge}   (Press [m] to switch mode)`, barRect.columns - 2),
      frame.theme.info,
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
    )
    return
  }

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
    },
  )
}
