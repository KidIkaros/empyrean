// Quick switcher: one keyboard path to every page, model, and appearance action.
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react"
import { Compass, Database, LayoutDashboard, MessageSquare, Moon, Network, ScrollText, Search, Settings2, Sparkles, Sun } from "lucide-react"
import { StateDot, stateOf } from "@/components/bits"
import { sakugaPaletteIn } from "@/lib/sakuga"
import type { FleetModel } from "@/lib/api"
import { displayNameOf } from "@/lib/names"
import { accessHref, chatHref, dataCenterHref, hrefOf, hubHref, logsHref, paletteShortcut, settingsHref, setupHref, type Theme } from "@/lib/ui"

interface Item {
  id: string
  label: string
  hint?: string
  group: string
  icon?: ReactNode
  keywords?: string
  onSelect: () => void
}

export function CommandPalette({
  open,
  onOpenChange,
  models,
  theme,
  onToggleTheme,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  models: FleetModel[]
  theme: Theme
  onToggleTheme: () => void
}) {
  const [query, setQuery] = useState("")
  const [active, setActive] = useState(0)
  const inputRef = useRef<HTMLInputElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const shortcut = paletteShortcut()

  useEffect(() => {
    if (!open) return
    const id = window.setTimeout(() => sakugaPaletteIn(panelRef.current), 0)
    return () => window.clearTimeout(id)
  }, [open])

  useEffect(() => {
    if (!open) return
    const id = window.setTimeout(() => inputRef.current?.focus(), 30)
    return () => window.clearTimeout(id)
  }, [open])

  const go = useCallback((hash: string) => {
    window.location.hash = hash
    onOpenChange(false)
  }, [onOpenChange])

  const groups = useMemo(() => {
    const pages: Item[] = [
      { id: "page-fleet", label: "Fleet", hint: "Live models, VRAM, and activity", group: "Navigate", icon: <LayoutDashboard />, onSelect: () => go(hrefOf(null)) },
      { id: "page-setup", label: "Setup", hint: "Hardware, wiring, and first-run checks", group: "Navigate", icon: <Sparkles />, onSelect: () => go(setupHref) },
      { id: "page-chat", label: "Chat", hint: "Talk to a model in the browser", group: "Navigate", icon: <MessageSquare />, onSelect: () => go(chatHref()) },
      { id: "page-hub", label: "Model Hub", hint: "Browse and add models", group: "Navigate", icon: <Compass />, onSelect: () => go(hubHref) },
      { id: "page-data", label: "Data Center", hint: "Usage, speed, and local history", group: "Navigate", icon: <Database />, onSelect: () => go(dataCenterHref) },
      { id: "page-network", label: "Connect", hint: "API endpoints, client setup, and sharing", group: "Navigate", icon: <Network />, onSelect: () => go(accessHref) },
      { id: "page-logs", label: "Logs", hint: "Engine and model log feed", group: "Navigate", icon: <ScrollText />, onSelect: () => go(logsHref) },
      { id: "page-settings", label: "Settings", hint: "TTL, tuning, telemetry, and this server", group: "Navigate", icon: <Settings2 />, onSelect: () => go(settingsHref) },
    ]
    const modelItems: Item[] = models.map((m) => ({
      id: `model-${m.id}`,
      label: displayNameOf(m),
      hint: displayNameOf(m) === m.id ? undefined : m.id,
      group: "Models",
      icon: <StateDot state={m.state} busy={(m.in_flight ?? 0) > 0} />,
      keywords: `${m.id} ${stateOf(m.state).label}`,
      onSelect: () => go(hrefOf(m.id)),
    }))
    const actions: Item[] = [
      {
        id: "action-theme",
        label: theme === "dark" ? "Switch to light theme" : "Switch to dark theme",
        group: "Appearance",
        icon: theme === "dark" ? <Sun /> : <Moon />,
        onSelect: () => { onToggleTheme(); onOpenChange(false) },
      },
    ]
    const all = [...pages, ...modelItems, ...actions]
    const q = query.trim().toLowerCase()
    const filtered = q
      ? all.filter((item) => `${item.label} ${item.hint ?? ""} ${item.keywords ?? ""}`.toLowerCase().includes(q))
      : all
    const out: Array<{ name: string; items: Item[] }> = []
    for (const item of filtered) {
      const last = out[out.length - 1]
      if (last && last.name === item.group) last.items.push(item)
      else out.push({ name: item.group, items: [item] })
    }
    return out
  }, [models, query, theme, go, onOpenChange, onToggleTheme])

  const flat = groups.flatMap((g) => g.items)
  const selected = flat[Math.min(active, Math.max(0, flat.length - 1))]

  if (!open) return null

  const choose = (item: Item | undefined) => {
    if (item) item.onSelect()
  }

  return (
    <div
      className="fixed inset-0 z-[70] flex items-start justify-center bg-black/35 p-4 pt-[12vh] backdrop-blur-[2px]"
      onMouseDown={(e) => { if (e.target === e.currentTarget) onOpenChange(false) }}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-label="Command palette"
        className="palette-panel w-full max-w-xl overflow-hidden rounded-2xl border border-border/80 bg-popover text-popover-foreground shadow-2xl"
        onKeyDown={(e) => {
          if (e.key === "Escape") { e.preventDefault(); onOpenChange(false) }
          else if (e.key === "ArrowDown") { e.preventDefault(); setActive((i) => Math.min(i + 1, Math.max(0, flat.length - 1))) }
          else if (e.key === "ArrowUp") { e.preventDefault(); setActive((i) => Math.max(i - 1, 0)) }
          else if (e.key === "Enter") { e.preventDefault(); choose(selected) }
        }}
      >
        <div className="flex items-center gap-2.5 border-b border-border/70 px-3.5">
          <Search className="size-4 shrink-0 text-muted-foreground" />
          <input
            ref={inputRef}
            value={query}
            onChange={(e) => { setQuery(e.target.value); setActive(0) }}
            placeholder="Jump to a page or model…"
            aria-label="Search pages, models, and actions"
            className="h-12 min-w-0 flex-1 bg-transparent text-sm outline-none placeholder:text-muted-foreground"
            autoComplete="off"
            spellCheck={false}
          />
          <kbd className="rounded-md border border-border/70 bg-muted/60 px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">esc</kbd>
        </div>
        <div className="max-h-[56vh] overflow-y-auto p-2" role="listbox" aria-label="Results">
          {groups.length === 0 && (
            <div className="px-3 py-10 text-center text-sm text-muted-foreground">
              No page or model matches “{query}”.
            </div>
          )}
          {groups.map((group) => (
            <div key={group.name} className="mb-1 last:mb-0">
              <div className="px-2.5 pb-1 pt-2 text-[10px] font-semibold tracking-[0.12em] text-muted-foreground uppercase">{group.name}</div>
              {group.items.map((item) => {
                const isActive = selected?.id === item.id
                return (
                  <button
                    key={item.id}
                    type="button"
                    role="option"
                    aria-selected={isActive}
                    onMouseMove={() => setActive(flat.findIndex((x) => x.id === item.id))}
                    onClick={() => choose(item)}
                    className={`flex w-full items-center gap-3 rounded-xl px-2.5 py-2 text-left text-sm transition-colors ${
                      isActive ? "bg-accent text-accent-foreground" : "text-foreground/85 hover:bg-accent/60"
                    }`}
                  >
                    <span className={`grid size-7 shrink-0 place-items-center rounded-lg ${isActive ? "bg-primary/15 text-primary" : "bg-muted/70 text-muted-foreground"} [&_svg]:size-3.5`}>{item.icon}</span>
                    <span className="min-w-0 flex-1">
                      <span className="block truncate font-medium">{item.label}</span>
                      {item.hint && <span className="block truncate text-xs text-muted-foreground">{item.hint}</span>}
                    </span>
                    {isActive && <span className="hidden shrink-0 text-[10px] font-medium text-muted-foreground sm:inline">Enter ↵</span>}
                  </button>
                )
              })}
            </div>
          ))}
        </div>
        <div className="flex items-center justify-between gap-3 border-t border-border/70 px-3.5 py-2 text-[11px] text-muted-foreground">
          <span><kbd className="font-mono">↑</kbd> <kbd className="font-mono">↓</kbd> move · <kbd className="font-mono">↵</kbd> open · <kbd className="font-mono">esc</kbd> close</span>
          <kbd className="rounded border border-border/70 bg-muted/50 px-1.5 py-0.5 font-mono text-[10px]">{shortcut}</kbd>
        </div>
      </div>
    </div>
  )
}
