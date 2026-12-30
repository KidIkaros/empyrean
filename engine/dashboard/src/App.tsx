// Empyrean Studio — the single unified control surface for the fleet.
// Zero API-key lockouts: no KeyDialog, no browser credential gate.
import { useCallback, useEffect, useState } from "react"
import { Compass, Database, LayoutDashboard, MessageSquare, Moon, Network, ScrollText, Search, Settings2, Sparkles, Sun } from "lucide-react"
import { Logo } from "@/components/logo"
import { StateDot, stateOf } from "@/components/bits"
import { Button } from "@/components/ui/button"
import { Sidebar, SidebarContent, SidebarFooter, SidebarGroup, SidebarGroupContent, SidebarGroupLabel, SidebarHeader, SidebarInset, SidebarMenu, SidebarMenuButton, SidebarMenuItem, SidebarProvider, SidebarTrigger } from "@/components/ui/sidebar"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"
import { TooltipProvider } from "@/components/ui/tooltip"
import { CommandPalette } from "@/components/command-palette"
import { JobBanner } from "@/components/job-banner"
import type { FleetModel } from "@/lib/api"
import { useFetched } from "@/lib/fetched"
import { fDur } from "@/lib/format"
import { displayNameOf } from "@/lib/names"
import { fleet, useScope } from "@/lib/store"
import { RANGES, accessHref, chatHref, dataCenterHref, hrefOf, hubHref, logsHref, paletteShortcut, setRange, setTheme, settingsHref, setupHref, useRange, useRoute, useTheme } from "@/lib/ui"
import { Notices } from "@/components/notices"
import { wireNotices } from "@/lib/notices"
import { ModelPage } from "@/pages/model"
import { Overview } from "@/pages/overview"
import { Settings } from "@/pages/settings"
import { Logs } from "@/pages/logs"
import { Access } from "@/pages/access"
import { ChatPage } from "@/pages/chat"
import { HubPage } from "@/pages/hub"
import { SetupPage } from "@/pages/setup"
import { DataCenterPage } from "@/pages/datacenter"
import { motion } from "motion/react"

export default function App() {
  const scope = useScope(fleet)
  const route = useRoute()
  const range = useRange()
  const theme = useTheme()
  const f = scope.live
  // If an unrecognized external Host reaches the server, fall back to /server_info gracefully
  // without ever prompting for an API key.
  const { data: info, error: infoError } = useFetched<ServerInfo>(scope.refused ? "server_info" : null)
  const solo: FleetModel | null = scope.refused && info?.server?.model
    ? {
        id: info.server.model,
        state: "resident",
        file: (info.engine?.container ?? "").split("/").pop() || undefined,
        capabilities: info.capabilities,
        tp: info.engine?.tensor_parallel,
        cards: info.engine?.devices?.map((d) => d.device),
      }
    : null
  const models = scope.refused ? (solo ? [solo] : []) : (f?.models ?? []).filter((m) => m.adapter !== true)
  const activeModels = models.filter((m) => !["active", "flagship", "fast"].includes(m.id) && (m.file || m.capabilities) && ["resident", "loading", "waiting", "restoring", "parked"].includes(m.state))
  const shown = scope.refused ? (solo?.id ?? null) : route.model
  const model = models.find((m) => m.id === shown)
  const stale = scope.loaded && scope.error !== null
  const [paletteOpen, setPaletteOpen] = useState(false)
  const toggleTheme = useCallback(() => setTheme(theme === "dark" ? "light" : "dark"), [theme])
  wireNotices()

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault()
        setPaletteOpen((open) => !open)
      }
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [])

  const pageTitle = route.data
    ? "Data Center"
    : route.setup
    ? "Setup"
    : route.chat
      ? "Chat"
      : route.hub
        ? "Model Hub"
        : route.settings
          ? "Settings"
          : route.logs
            ? "Logs"
            : route.access
              ? "Connect"
              : shown ?? "Fleet"
  useEffect(() => {
    document.title = `${pageTitle} · Empyrean Studio`
  }, [pageTitle])

  const pageKey = route.data
    ? "data"
    : route.setup
    ? "setup"
    : route.chat
      ? "chat"
      : route.hub
        ? "hub"
        : route.settings
          ? "settings"
          : route.logs
            ? "logs"
            : route.access
              ? "access"
              : shown ?? "overview"

  return (
    <TooltipProvider delay={150}>
      <Notices />
      <SidebarProvider>
        <Sidebar role="navigation" aria-label="Empyrean Studio">
          <SidebarHeader className="px-3 pt-3 pb-1">
            <a href={hrefOf(null)} className="group flex items-center gap-2.5 rounded-xl px-1 py-1.5 outline-none focus-visible:ring-2 focus-visible:ring-ring/60">
              <span className="grid size-8 shrink-0 place-items-center rounded-xl bg-primary text-primary-foreground shadow-sm ring-1 ring-primary/30 transition-transform duration-200 group-hover:scale-105">
                <Logo className="size-4.5" />
              </span>
              <div className="flex min-w-0 flex-col leading-none">
                <span className="text-[15px] font-semibold tracking-tight">Empyrean</span>
                <span className="mt-1 text-[10px] font-semibold tracking-[0.18em] text-primary/90 uppercase">Studio</span>
              </div>
            </a>
          </SidebarHeader>
          <SidebarContent>
            <div className="px-2 pb-2">
              <button
                type="button"
                onClick={() => setPaletteOpen(true)}
                aria-label="Find a model or page"
                className="flex h-9 w-full items-center gap-2 rounded-lg border border-sidebar-border/70 bg-card/50 px-2.5 text-xs text-muted-foreground shadow-xs transition-colors hover:bg-sidebar-accent/70 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
              >
                <Search className="size-3.5 shrink-0" />
                <span className="flex-1 truncate text-left">Find a model…</span>
                <kbd className="rounded border border-sidebar-border/80 bg-background/40 px-1 py-0.5 font-mono text-[10px] text-muted-foreground">{paletteShortcut()}</kbd>
              </button>
            </div>
            {!scope.refused && (
              <>
                <SidebarGroup className="py-1">
                  <SidebarGroupLabel className="h-7 pb-1 text-[10px] font-semibold tracking-[0.13em] uppercase">Workspace</SidebarGroupLabel>
                  <SidebarGroupContent>
                    <SidebarMenu>
                      <SidebarMenuItem>
                        <SidebarMenuButton isActive={route.model === null && !route.data && !route.setup && !route.chat && !route.hub && !route.settings && !route.logs && !route.access} render={<a href={hrefOf(null)} />}>
                          <LayoutDashboard />Fleet
                        </SidebarMenuButton>
                      </SidebarMenuItem>
                      <SidebarMenuItem>
                        <SidebarMenuButton isActive={route.chat} render={<a href={chatHref()} />}>
                          <MessageSquare />Chat
                        </SidebarMenuButton>
                      </SidebarMenuItem>
                      <SidebarMenuItem>
                        <SidebarMenuButton isActive={route.hub} render={<a href={hubHref} />}>
                          <Compass />Model Hub
                        </SidebarMenuButton>
                      </SidebarMenuItem>
                      <SidebarMenuItem>
                        <SidebarMenuButton isActive={route.data} render={<a href={dataCenterHref} />}>
                          <Database />Data Center
                        </SidebarMenuButton>
                      </SidebarMenuItem>
                      <SidebarMenuItem>
                        <SidebarMenuButton isActive={route.setup} render={<a href={setupHref} />}>
                          <Sparkles />Setup
                        </SidebarMenuButton>
                      </SidebarMenuItem>
                    </SidebarMenu>
                  </SidebarGroupContent>
                </SidebarGroup>
                <SidebarGroup className="py-1">
                  <SidebarGroupLabel className="h-7 pb-1 text-[10px] font-semibold tracking-[0.13em] uppercase">System</SidebarGroupLabel>
                  <SidebarGroupContent>
                    <SidebarMenu>
                      <SidebarMenuItem>
                        <SidebarMenuButton isActive={route.access} render={<a href={accessHref} />}>
                          <Network />Connect
                        </SidebarMenuButton>
                      </SidebarMenuItem>
                      <SidebarMenuItem>
                        <SidebarMenuButton isActive={route.logs} render={<a href={logsHref} />}>
                          <ScrollText />Logs
                        </SidebarMenuButton>
                      </SidebarMenuItem>
                      <SidebarMenuItem>
                        <SidebarMenuButton isActive={route.settings} render={<a href={settingsHref} />}>
                          <Settings2 />Settings
                        </SidebarMenuButton>
                      </SidebarMenuItem>
                    </SidebarMenu>
                  </SidebarGroupContent>
                </SidebarGroup>
              </>
            )}
            {activeModels.length > 0 && (
              <SidebarGroup className="pt-2">
                <div className="flex items-center justify-between px-2 pb-1">
                  <SidebarGroupLabel className="h-6 px-0 text-[10px] font-semibold tracking-[0.13em] uppercase">In memory</SidebarGroupLabel>
                  <span className="num text-[10px] text-muted-foreground/80">{activeModels.length}</span>
                </div>
                <SidebarGroupContent>
                  <SidebarMenu>
                    {activeModels.slice(0, 4).map((m) => (
                      <SidebarMenuItem key={m.id}>
                        <SidebarMenuButton
                          isActive={shown === m.id}
                          tooltip={`${displayNameOf(m)} — ${m.error ?? stateOf(m.state).label}`}
                          render={<a href={hrefOf(m.id, route.model ? route.tab : "performance")} />}
                        >
                          <span className="grid size-4 place-items-center"><StateDot state={m.state} busy={(m.in_flight ?? 0) > 0} /></span>
                          <span className="sr-only">{stateOf(m.state).label}</span>{" "}
                          <span className="truncate">{displayNameOf(m)}</span>
                        </SidebarMenuButton>
                      </SidebarMenuItem>
                    ))}
                    {activeModels.length > 4 && (
                      <SidebarMenuItem>
                        <SidebarMenuButton render={<a href={hrefOf(null)} />} className="h-8 text-xs text-muted-foreground">
                          <span className="pl-1">View all {activeModels.length} active models</span>
                        </SidebarMenuButton>
                      </SidebarMenuItem>
                    )}
                  </SidebarMenu>
                </SidebarGroupContent>
              </SidebarGroup>
            )}
          </SidebarContent>
          <SidebarFooter className="px-3 pb-3">
            <div className="flex items-center justify-between gap-2 rounded-xl border border-sidebar-border/70 bg-sidebar-accent/35 px-2.5 py-2 text-[11px] text-muted-foreground">
              <span className="inline-flex min-w-0 items-center gap-1.5">
                <span className={`size-1.5 shrink-0 rounded-full ${stale ? "bg-warn" : f ? "bg-ok" : "bg-idle"}`} />
                <span className="truncate">{stale ? "Stale · retrying" : f ? "Fleet online" : info?.server?.version ? info.server.version : "Connecting…"}</span>
              </span>
              {f && <span className="num shrink-0 whitespace-nowrap">{f.version} · up {fDur(f.uptime_s)}</span>}
            </div>
          </SidebarFooter>
        </Sidebar>
        <SidebarInset className="min-w-0 bg-transparent">
          <header className="glass-bar sticky top-0 z-30 flex h-14 shrink-0 items-center gap-2 border-b border-border/60 px-3 md:px-5">
            <SidebarTrigger className="-ml-1" />
            <h1 className="min-w-0 truncate text-[15px] font-semibold tracking-tight">{pageTitle}</h1>
            <div className="ml-auto flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => setPaletteOpen(true)}
                aria-label="Search pages and models"
                className="inline-flex h-8 shrink-0 items-center gap-2 rounded-lg border border-border/70 bg-card/60 px-2 text-xs text-muted-foreground shadow-xs transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
              >
                <Search className="size-3.5" />
                <span className="hidden sm:inline">Jump to…</span>
                <kbd className="hidden rounded border border-border/70 bg-muted/60 px-1 py-0.5 font-mono text-[10px] md:inline">{paletteShortcut()}</kbd>
              </button>
              {!route.chat && !route.hub && !route.setup && !route.data && (
                <ToggleGroup value={[String(range)]} onValueChange={(v) => { if (v.length) setRange(Number(v[v.length - 1])) }} variant="outline" size="sm" aria-label="Time range">
                  {RANGES.map(([s, label]) => <ToggleGroupItem key={s} value={String(s)} className="num px-2.5 text-xs">{label}</ToggleGroupItem>)}
                </ToggleGroup>
              )}
              <Button variant="ghost" size="icon-sm" aria-label={theme === "dark" ? "Switch to light theme" : "Switch to dark theme"} onClick={toggleTheme}>{theme === "dark" ? <Sun /> : <Moon />}</Button>
            </div>
          </header>
          <JobBanner />
          <div className="min-w-0">
            <motion.div
              key={pageKey}
              initial={{ opacity: 0, y: 6 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.2, ease: "easeOut" }}
            >
              {route.data ? <DataCenterPage />
                : route.setup ? <SetupPage />
                : route.chat ? <ChatPage initialModel={route.chatModel} />
                : route.hub ? <HubPage />
                : route.settings ? <Settings />
                : route.logs ? <Logs />
                : route.access ? <Access />
                : shown !== null ? <ModelPage key={shown} id={shown} tab={route.tab} model={model} readonly={scope.refused} />
                : scope.refused ? (
                    <div className="max-w-prose p-6 text-sm text-muted-foreground">
                      {infoError
                        ? <>This host header (<code className="rounded bg-muted px-1 py-0.5 text-xs">{location.hostname}</code>) is not listed in <code className="rounded bg-muted px-1 py-0.5 text-xs">server.allow-host</code> in <code className="rounded bg-muted px-1 py-0.5 text-xs">fleet.yaml</code>. Add it there to open Empyrean Studio from this hostname, or connect via <a className="text-primary underline" href={`http://127.0.0.1:${location.port}/`}>http://127.0.0.1:{location.port}/</a> or your LAN/Tailscale IP. No API key is needed.</>
                        : "Connecting…"}
                    </div>
                  )
                : <Overview />}
            </motion.div>
          </div>
        </SidebarInset>
      </SidebarProvider>
      <CommandPalette key={paletteOpen ? "open" : "closed"} open={paletteOpen} onOpenChange={setPaletteOpen} models={models} theme={theme} onToggleTheme={toggleTheme} />
    </TooltipProvider>
  )
}

interface ServerInfo {
  server?: { model?: string; version?: string }
  capabilities?: Record<string, unknown>
  engine?: { container?: string; tensor_parallel?: number; devices?: { device: number }[] }
}
