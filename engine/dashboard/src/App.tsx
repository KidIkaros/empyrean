// Empyrean Studio — the single unified control surface for the fleet.
// Zero API-key lockouts: no KeyDialog, no browser credential gate.
import { useEffect } from "react"
import { Compass, LayoutDashboard, MessageSquare, Moon, Network, ScrollText, Settings2, Sparkles, Sun } from "lucide-react"
import { Logo } from "@/components/logo"
import { StateDot, stateOf } from "@/components/bits"
import { Button } from "@/components/ui/button"
import { Sidebar, SidebarContent, SidebarFooter, SidebarGroup, SidebarGroupContent, SidebarGroupLabel, SidebarHeader, SidebarInset, SidebarMenu, SidebarMenuBadge, SidebarMenuButton, SidebarMenuItem, SidebarProvider, SidebarTrigger } from "@/components/ui/sidebar"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"
import { TooltipProvider } from "@/components/ui/tooltip"
import type { FleetModel } from "@/lib/api"
import { useFetched } from "@/lib/fetched"
import { fDur } from "@/lib/format"
import { displayNameOf } from "@/lib/names"
import { fleet, useScope } from "@/lib/store"
import { RANGES, accessHref, chatHref, hrefOf, hubHref, logsHref, setRange, setTheme, settingsHref, setupHref, useRange, useRoute, useTheme } from "@/lib/ui"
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
  const shown = scope.refused ? (solo?.id ?? null) : route.model
  const model = models.find((m) => m.id === shown)
  const stale = scope.loaded && scope.error !== null
  wireNotices()

  const pageTitle = route.setup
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
              ? "Network"
              : shown ?? "Fleet"
  useEffect(() => {
    document.title = `${pageTitle} · Empyrean Studio`
  }, [pageTitle])

  const pageKey = route.setup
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
          <SidebarHeader>
            <a href={hrefOf(null)} className="flex items-center gap-2.5 px-2 py-1.5">
              <Logo className="size-7 text-primary" />
              <div className="flex flex-col leading-none">
                <span className="text-[15px] font-semibold tracking-tight">Empyrean</span>
                <span className="text-[10px] font-medium tracking-widest text-primary/90 uppercase">Studio</span>
              </div>
            </a>
          </SidebarHeader>
          <SidebarContent>
            {!scope.refused && (
              <SidebarGroup>
                <SidebarGroupContent>
                  <SidebarMenu>
                    <SidebarMenuItem>
                      <SidebarMenuButton isActive={route.model === null && !route.setup && !route.chat && !route.hub && !route.settings && !route.logs && !route.access} render={<a href={hrefOf(null)} />}>
                        <LayoutDashboard />Fleet
                      </SidebarMenuButton>
                    </SidebarMenuItem>
                    <SidebarMenuItem>
                      <SidebarMenuButton isActive={route.setup} render={<a href={setupHref} />}>
                        <Sparkles />Setup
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
                      <SidebarMenuButton isActive={route.access} render={<a href={accessHref} />}>
                        <Network />Network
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
            )}
            <SidebarGroup>
              <SidebarGroupLabel>Models</SidebarGroupLabel>
              <SidebarGroupContent>
                <SidebarMenu>
                  {models.map((m) => (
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
                      {(m.in_flight ?? 0) > 0 && <SidebarMenuBadge className="num">{m.in_flight}</SidebarMenuBadge>}
                    </SidebarMenuItem>
                  ))}
                </SidebarMenu>
              </SidebarGroupContent>
            </SidebarGroup>
          </SidebarContent>
          <SidebarFooter>
            <div className="num flex items-center justify-between px-2 pb-1 text-xs text-muted-foreground">
              <span>{f ? `${f.version} · up ${fDur(f.uptime_s)}` : info?.server?.version ? info.server.version : "Connecting…"}</span>
              {stale && <span className="text-warn">no answer</span>}
            </div>
          </SidebarFooter>
        </Sidebar>
        <SidebarInset className="min-w-0">
          <header className="sticky top-0 z-20 flex h-13 shrink-0 items-center gap-2 border-b bg-background/85 px-3 backdrop-blur md:px-5">
            <SidebarTrigger className="-ml-1" />
            <h1 className="truncate text-sm font-medium">{pageTitle}</h1>
            <div className="ml-auto flex items-center gap-1.5">
              {!route.chat && !route.hub && !route.setup && (
                <ToggleGroup value={[String(range)]} onValueChange={(v) => { if (v.length) setRange(Number(v[v.length - 1])) }} variant="outline" size="sm" aria-label="Time range">
                  {RANGES.map(([s, label]) => <ToggleGroupItem key={s} value={String(s)} className="num px-2.5 text-xs">{label}</ToggleGroupItem>)}
                </ToggleGroup>
              )}
              <Button variant="ghost" size="icon-sm" aria-label={theme === "dark" ? "Switch to light theme" : "Switch to dark theme"} onClick={() => setTheme(theme === "dark" ? "light" : "dark")}>{theme === "dark" ? <Sun /> : <Moon />}</Button>
            </div>
          </header>
          <div className="min-w-0">
            <motion.div
              key={pageKey}
              initial={{ opacity: 0, y: 6 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.2, ease: "easeOut" }}
            >
              {route.setup ? <SetupPage />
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
    </TooltipProvider>
  )
}

interface ServerInfo {
  server?: { model?: string; version?: string }
  capabilities?: Record<string, unknown>
  engine?: { container?: string; tensor_parallel?: number; devices?: { device: number }[] }
}
