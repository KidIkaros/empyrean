// The shell: the models down the side, the chosen view beside them, and the controls that apply
// to every view (the charts' window, the theme, the key of a server that asks for one).
import { useEffect, useState } from "react"
import { KeyRound, LayoutDashboard, Moon, Network, ScrollText, Settings2, Sun } from "lucide-react"
import { Logo } from "@/components/logo"
import { StateDot, stateOf } from "@/components/bits"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Sidebar, SidebarContent, SidebarFooter, SidebarGroup, SidebarGroupContent, SidebarGroupLabel, SidebarHeader, SidebarInset, SidebarMenu, SidebarMenuBadge, SidebarMenuButton, SidebarMenuItem, SidebarProvider, SidebarTrigger } from "@/components/ui/sidebar"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"
import { TooltipProvider } from "@/components/ui/tooltip"
import { auth, type FleetModel } from "@/lib/api"
import { useFetched } from "@/lib/fetched"
import { fDur } from "@/lib/format"
import { fleet, useScope } from "@/lib/store"
import { RANGES, accessHref, hrefOf, logsHref, setRange, setTheme, settingsHref, useRange, useRoute, useTheme } from "@/lib/ui"
import { Notices } from "@/components/notices"
import { wireNotices } from "@/lib/notices"
import { ModelPage } from "@/pages/model"
import { Overview } from "@/pages/overview"
import { Settings } from "@/pages/settings"
import { Logs } from "@/pages/logs"
import { Access } from "@/pages/access"
import { motion } from "motion/react"

export default function App() {
  const scope = useScope(fleet)
  const route = useRoute()
  const range = useRange()
  const theme = useTheme()
  const f = scope.live
  // A server without a key shows its fleet to its own machine only. From elsewhere the page is
  // the model the server answers with by default, as /server_info names it.
  const { data: info, error: infoError } = useFetched<ServerInfo>(scope.refused ? "server_info" : null)
  const solo: FleetModel | null = scope.refused && info?.server?.model
    ? { id: info.server.model, state: "resident", file: (info.engine?.container ?? "").split("/").pop() || undefined, capabilities: info.capabilities,
        tp: info.engine?.tensor_parallel, cards: info.engine?.devices?.map((d) => d.device) }
    : null
  const models = scope.refused ? (solo ? [solo] : []) : (f?.models ?? [])
  const shown = scope.refused ? (solo?.id ?? null) : route.model
  const model = models.find((m) => m.id === shown)
  const stale = scope.loaded && scope.error !== null
  wireNotices()
  useEffect(() => { document.title = shown ? shown + " · empyrean" : "empyrean" }, [shown])

  return (
    <TooltipProvider delay={150}>
      <Notices />
      <SidebarProvider>
        <Sidebar role="navigation" aria-label="Dashboard">
          <SidebarHeader>
            <a href={hrefOf(null)} className="flex items-center gap-2.5 px-2 py-1.5">
              <Logo className="size-7 text-primary" />
              <span className="text-[15px] font-semibold tracking-tight">empyrean</span>
            </a>
          </SidebarHeader>
          <SidebarContent>
            {!scope.refused && (
              <SidebarGroup>
                <SidebarGroupContent>
                  <SidebarMenu>
                    <SidebarMenuItem>
                      <SidebarMenuButton isActive={route.model === null && !route.settings && !route.logs && !route.access} render={<a href={hrefOf(null)} />}><LayoutDashboard />Overview</SidebarMenuButton>
                    </SidebarMenuItem>
                    <SidebarMenuItem>
                      <SidebarMenuButton isActive={route.logs} render={<a href={logsHref} />}><ScrollText />Logs</SidebarMenuButton>
                    </SidebarMenuItem>
                    <SidebarMenuItem>
                      <SidebarMenuButton isActive={route.access} render={<a href={accessHref} />}><Network />Access</SidebarMenuButton>
                    </SidebarMenuItem>
                    <SidebarMenuItem>
                      <SidebarMenuButton isActive={route.settings} render={<a href={settingsHref} />}><Settings2 />Settings</SidebarMenuButton>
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
                      <SidebarMenuButton isActive={shown === m.id} tooltip={`${m.id} — ${m.error ?? stateOf(m.state).label}`} render={<a href={hrefOf(m.id, route.model ? route.tab : "performance")} />}>
                        <span className="grid size-4 place-items-center"><StateDot state={m.state} busy={(m.in_flight ?? 0) > 0} /></span>
                        <span className="sr-only">{stateOf(m.state).label}</span>{" "}
                        <span className="truncate [direction:rtl] [text-align:left]">{m.id}</span>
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
            {shown
              ? <span className="truncate text-sm font-medium">{shown}</span>
              : <h1 className="truncate text-sm font-medium">{route.settings ? "Settings" : route.logs ? "Logs" : route.access ? "Access" : "Overview"}</h1>}
            <div className="ml-auto flex items-center gap-1.5">
              <ToggleGroup value={[String(range)]} onValueChange={(v) => { if (v.length) setRange(Number(v[v.length - 1])) }} variant="outline" size="sm" aria-label="Time range">
                {RANGES.map(([s, label]) => <ToggleGroupItem key={s} value={String(s)} className="num px-2.5 text-xs">{label}</ToggleGroupItem>)}
              </ToggleGroup>
              <Button variant="ghost" size="icon-sm" aria-label={theme === "dark" ? "Switch to light theme" : "Switch to dark theme"} onClick={() => setTheme(theme === "dark" ? "light" : "dark")}>{theme === "dark" ? <Sun /> : <Moon />}</Button>
            </div>
          </header>
          <div className="min-w-0">
            {/* page crossings fade and rise once — 200ms ease-out, the design system's
                one motion law; keyed by the route so each surface arrives as itself */}
            <motion.div
              key={route.settings ? "settings" : route.logs ? "logs" : route.access ? "access" : shown ?? "overview"}
              initial={{ opacity: 0, y: 6 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.2, ease: "easeOut" }}
            >
            {route.settings ? <Settings />
              : route.logs ? <Logs />
              : route.access ? <Access />
              : shown !== null ? <ModelPage key={shown} id={shown} tab={route.tab} model={model} readonly={scope.refused} />
              : scope.refused ? (
                  // A server of several models without a key names no model to show from elsewhere.
                  <div className="max-w-prose p-6 text-sm text-muted-foreground">
                    {infoError ? "This server has no API key, so its dashboard is only available on the machine it runs on. Start it with an API key to open it from other devices." : "Connecting…"}
                  </div>
                )
              : <Overview />}
            </motion.div>
          </div>
        </SidebarInset>
      </SidebarProvider>
      <KeyDialog />
    </TooltipProvider>
  )
}

interface ServerInfo {
  server?: { model?: string; version?: string }
  capabilities?: Record<string, unknown>
  engine?: { container?: string; tensor_parallel?: number; devices?: { device: number }[] }
}

/** Asked once a request comes back refused: the server was started with an API key. */
function KeyDialog() {
  const [, bump] = useState(0)
  const [value, setValue] = useState("")
  useEffect(() => auth.subscribe(() => bump((n) => n + 1)), [])
  const refused = auth.refusedKey
  return (
    <Dialog open={auth.needed}>
      <DialogContent showCloseButton={false}>
        <form onSubmit={(e) => { e.preventDefault(); auth.set(value.trim()) }} className="contents">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2"><KeyRound className="size-4" />{refused ? "Stored key refused" : "Enter API key"}</DialogTitle>
            <DialogDescription>{refused ? "The key this browser holds was refused — rotated, revoked, or minted elsewhere. " : ""}This fleet&apos;s keyring requires a key. It is saved in this browser only. The frictionless path: close this dialog and open the dashboard with <code className="text-[11px]">rx9060xt-serve.sh dashboard</code> on the serving machine — the launcher hands a key over automatically. Keys themselves are minted server-side: the radtui Access tab&apos;s keys surface, or <code className="text-[11px]">/admin/keys</code> for scripting.</DialogDescription>
          </DialogHeader>
          <Input type="password" autoFocus value={value} onChange={(e) => setValue(e.target.value)} placeholder="API key" autoComplete="off" />
          <DialogFooter><Button type="submit" disabled={!value.trim()}>Save</Button></DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
