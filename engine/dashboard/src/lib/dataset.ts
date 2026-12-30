// Turn saved Studio chat threads into a clean, local fine-tune dataset. No prompts leave the browser.
import type { ChatThread } from "./chat"

export type DatasetMessage = { role: "system" | "user" | "assistant"; content: string }
export type DatasetRow = { messages: DatasetMessage[] }

/** Keep only clean, visible turns. Reasoning traces and failed replies are left out. */
export function cleanMessages(thread: ChatThread): DatasetMessage[] {
  const out: DatasetMessage[] = []
  for (const m of thread.messages) {
    if (m.error) continue
    if (m.role !== "system" && m.role !== "user" && m.role !== "assistant") continue
    const content = m.content.trim()
    if (!content) continue
    out.push({ role: m.role, content })
  }
  return out
}

/** A usable training row needs at least one user turn and one assistant answer. */
export function buildFineTuneRow(thread: ChatThread): DatasetRow | null {
  const messages = cleanMessages(thread)
  if (!messages.some((m) => m.role === "user") || !messages.some((m) => m.role === "assistant")) return null
  return { messages }
}

export function usableThreads(threads: ChatThread[]): ChatThread[] {
  return threads.filter((t) => buildFineTuneRow(t) !== null)
}

export function buildDataset(threads: ChatThread[], selectedIds?: Set<string>): DatasetRow[] {
  const rows: DatasetRow[] = []
  for (const t of threads) {
    if (selectedIds && !selectedIds.has(t.id)) continue
    const row = buildFineTuneRow(t)
    if (row) rows.push(row)
  }
  return rows
}

export function datasetJsonl(rows: DatasetRow[]): string {
  if (rows.length === 0) return ""
  return rows.map((r) => JSON.stringify(r)).join("\n") + "\n"
}

export function estimateDatasetTokens(rows: DatasetRow[]): number {
  let chars = 0
  for (const r of rows) for (const m of r.messages) chars += m.content.length
  return Math.round(chars / 4)
}
