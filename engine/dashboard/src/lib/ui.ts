// What the viewer chose, kept across reloads where the browser lets the page keep anything: the
// theme, the charts' time window, and the view named by the address's fragment.
import { useSyncExternalStore } from "react"

function store<T>(initial: T) {
  let value = initial
  const subs = new Set<() => void>()
  return {
    get: () => value,
    set(v: T) { if (v !== value) { value = v; subs.forEach((f) => f()) } },
    subscribe(f: () => void) { subs.add(f); return () => { subs.delete(f) } },
  }
}
const read = (k: string): string | null => { try { return localStorage.getItem(k) } catch { return null } }
const write = (k: string, v: string) => { try { localStorage.setItem(k, v) } catch { /* storage may be blocked */ } }

export type Theme = "dark" | "light"
const theme = store<Theme>(document.documentElement.classList.contains("dark") ? "dark" : "light")
export function setTheme(t: Theme) {
  document.documentElement.classList.toggle("dark", t === "dark")
  write("radiance.theme", t)
  theme.set(t)
}
export const useTheme = () => useSyncExternalStore(theme.subscribe, theme.get)

export const RANGES = [[60, "1m"], [300, "5m"], [900, "15m"], [3600, "1h"]] as const
const stored = Number(read("radiance.range"))
const range = store<number>(RANGES.some(([s]) => s === stored) ? stored : 300)
export function setRange(s: number) { write("radiance.range", String(s)); range.set(s) }
export const useRange = () => useSyncExternalStore(range.subscribe, range.get)

export type Tab = "performance" | "requests" | "sessions" | "details"
export interface Route { model: string | null; tab: Tab; chat: boolean; chatModel: string | null; hub: boolean; settings: boolean; logs: boolean; access: boolean; setup: boolean; data: boolean }
const TABS: Tab[] = ["performance", "requests", "sessions", "details"]
const emptyRoute: Route = { model: null, tab: "performance", chat: false, chatModel: null, hub: false, settings: false, logs: false, access: false, setup: false, data: false }
function parse(): Route {
  if (location.hash.startsWith("#/data")) return { ...emptyRoute, data: true }
  if (location.hash.startsWith("#/setup")) return { ...emptyRoute, setup: true }
  if (location.hash.startsWith("#/settings")) return { ...emptyRoute, settings: true }
  if (location.hash.startsWith("#/logs")) return { ...emptyRoute, logs: true }
  if (location.hash.startsWith("#/access")) return { ...emptyRoute, access: true }
  if (location.hash.startsWith("#/hub")) return { ...emptyRoute, hub: true }
  const cm = /^#\/chat(?:\/([^/?#]+))?/.exec(location.hash)
  if (cm) return { ...emptyRoute, chat: true, chatModel: cm[1] ? decodeURIComponent(cm[1]) : null }
  const m = /^#\/m\/([^/]+)(?:\/([a-z]+))?/.exec(location.hash)
  if (!m) return { ...emptyRoute }
  const tab = TABS.includes(m[2] as Tab) ? (m[2] as Tab) : "performance"
  return { ...emptyRoute, model: decodeURIComponent(m[1]), tab }
}
let current = parse()
const routeSubs = new Set<() => void>()
window.addEventListener("hashchange", () => { current = parse(); routeSubs.forEach((f) => f()) })
export const useRoute = () => useSyncExternalStore((f) => { routeSubs.add(f); return () => { routeSubs.delete(f) } }, () => current)
export const hrefOf = (model: string | null, tab: Tab = "performance") => (model === null ? "#/" : "#/m/" + encodeURIComponent(model) + "/" + tab)
export const chatHref = (model?: string | null) => (model ? "#/chat/" + encodeURIComponent(model) : "#/chat")
export const hubHref = "#/hub"
export const settingsHref = "#/settings"
export const logsHref = "#/logs"
export const accessHref = "#/access"
export const setupHref = "#/setup"
export const dataCenterHref = "#/data"
export const hubJobsHref = "#/hub?tab=installs"
/** Short label for the command palette shortcut, matching the host OS. */
export function paletteShortcut(): string {
  return typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform) ? "⌘K" : "Ctrl K"
}
