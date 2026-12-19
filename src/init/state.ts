/* Wizard resume state — every completed chapter is recorded, so an interrupted or
 * partially-failed init picks up where it left off. Idempotency is the recovery philosophy:
 * chapters verify their own completion rather than trusting the file blindly. */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"

export type ChapterId =
  | "preflight"
  | "engine"
  | "models"
  | "convert"
  | "tune"
  | "fleet"
  | "harnesses"
  | "identity"
  | "mesh"
  | "ceremony"

export const CHAPTER_ORDER: ChapterId[] = [
  "preflight",
  "engine",
  "models",
  "convert",
  "tune",
  "fleet",
  "harnesses",
  "identity",
  "mesh",
  "ceremony",
]

export interface WizardState {
  version: 1
  completed: Partial<Record<ChapterId, string>> // chapter → ISO timestamp
  facts: {
    vramGiB?: number | null
    gpuModel?: string
    enginePath?: string
    selectedModels?: string[]
    fleetModel?: string
  }
}

export function defaultStatePath(home = homedir()): string {
  return join(home, ".config", "empyrean", "init-state.json")
}

export function loadState(path = defaultStatePath()): WizardState {
  try {
    if (existsSync(path)) {
      const parsed = JSON.parse(readFileSync(path, "utf8"))
      if (parsed && typeof parsed === "object" && parsed.version === 1) return parsed as WizardState
    }
  } catch {
    /* corrupt state file — start clean rather than trap the user */
  }
  return { version: 1, completed: {}, facts: {} }
}

export function saveState(state: WizardState, path = defaultStatePath()): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, JSON.stringify(state, null, 2) + "\n", { mode: 0o600 })
}

export function markComplete(state: WizardState, chapter: ChapterId): WizardState {
  return {
    ...state,
    completed: { ...state.completed, [chapter]: new Date().toISOString() },
  }
}

/* the chapters a --resume run still owes the user, in canonical order */
export function remainingChapters(state: WizardState): ChapterId[] {
  return CHAPTER_ORDER.filter((c) => !state.completed[c])
}
