import { type ChildProcess, spawn } from "node:child_process"
import { createStateStore, type Spec } from "@json-render/core"
import { Dialog, drawBox, type Frame, Input, Listbox, type Rect, ScrollArea, split, text, truncate } from "tui"
import { type BindMode, type RadTuiUserConfig, type VallumMode } from "../config.ts"
import { renderGenUiSpec } from "../genui/renderer.ts"
import { createInitialKeyringState, renderKeyringView, type KeyringState } from "./keyring.ts"
import { allowVallumPeerPin, findRadcoreBin, startVallumTunnelServer, stopVallumTunnelDaemon } from "../radcore.ts"
import {
  buildEndpointInfo,
  buildVallumBridgeCommand,
  deriveLanSubnet,
  formatShortVallumPin,
  getDisplayHost,
  needsMediumReasoning,
  type TelemetrySnapshot,
} from "../system.ts"
import { renderButtonRowSuffix, renderSemanticButtonRow, shouldActivateListValue } from "../ui.ts"
import { pinprint, tokens } from "../theme.ts"

export interface NetworkState {
  subview: "access" | "vallum" | "keys"
  keyring: KeyringState
  selectedChoice: string
  vallumLogs: string[]
  vallumRunning: boolean
  vallumChild: ChildProcess | null
  editingField: "none" | "rendezvous" | "phrase"
  notice: string
  apiTestLine: string
  apiTestRunning: boolean
  rebindMessage: string
  vallumPeerInputOpen: boolean
  vallumPeerInput: string
}

export function createInitialNetworkState(bindMode: BindMode): NetworkState {
  return {
    subview: "access",
    keyring: createInitialKeyringState(),
    selectedChoice: bindMode,
    vallumLogs: [],
    vallumRunning: false,
    vallumChild: null,
    editingField: "none",
    notice: "",
    apiTestLine: "",
    apiTestRunning: false,
    rebindMessage: "",
    vallumPeerInputOpen: false,
    vallumPeerInput: "",
  }
}

export async function toggleVallumTunnelServer(
  st: NetworkState,
  cfg: RadTuiUserConfig,
  tel: TelemetrySnapshot,
): Promise<void> {
  if (!findRadcoreBin()) {
    st.notice = "Native empyrean-mesh binary not built yet — run cargo build --release in radcore/."
    return
  }
  if (tel.tunnelRunning) {
    const res = await stopVallumTunnelDaemon()
    st.notice = res.message
    st.vallumLogs.push(res.message)
    return
  }
  const targetPort = tel.serverPort || cfg.port || 8098
  const res = startVallumTunnelServer({
    listenAddr: "0.0.0.0:9443",
    targetAddr: `127.0.0.1:${targetPort}`,
  })
  st.notice = res.message
  st.vallumLogs.push(res.message)
}

export async function submitVallumPeerPin(st: NetworkState): Promise<void> {
  const pin = st.vallumPeerInput.trim()
  if (!pin) {
    st.notice = "Enter a valid vallum1:0007:... peer public pin first."
    return
  }
  const res = await allowVallumPeerPin(pin)
  st.notice = res.message
  st.vallumLogs.push(res.message)
  if (res.ok) {
    st.vallumPeerInput = ""
    st.vallumPeerInputOpen = false
  }
}

export function cycleVallumMode(cfg: RadTuiUserConfig): VallumMode {
  const order: VallumMode[] = ["vallum-lan", "vallum-offer", "vallum-join", "tailnet-direct"]
  const next = order[(order.indexOf(cfg.vallum.mode) + 1) % order.length]!
  cfg.vallum.mode = next
  return next
}

export function getRemoteCopyCommand(
  cfg: RadTuiUserConfig,
  tel: TelemetrySnapshot,
): {
  host: string
  hermesCmd: string
  localOmhCmd: string
  curlCmd: string
  openAiBaseUrl: string
  anthropicMessagesUrl: string
  dashboardUrl: string
  portlessBaseUrl: string
  httpsTailnetUrl: string
  httpsTailnetBaseUrl: string
  bindWarning: string
  isRemoteReachable: boolean
} {
  const info = buildEndpointInfo(cfg, tel)
  return {
    host: info.host,
    hermesCmd: info.remoteOmhCmd,
    localOmhCmd: info.localOmhCmd,
    curlCmd: info.curlCmd,
    openAiBaseUrl: info.openAiBaseUrl,
    anthropicMessagesUrl: info.anthropicMessagesUrl,
    dashboardUrl: info.dashboardUrl,
    portlessBaseUrl: info.portlessBaseUrl,
    httpsTailnetUrl: info.httpsTailnetUrl,
    httpsTailnetBaseUrl: info.httpsTailnetBaseUrl,
    bindWarning: info.bindWarning,
    isRemoteReachable: info.isRemoteReachable,
  }
}

export function getVallumCopyCommand(cfg: RadTuiUserConfig, tel: TelemetrySnapshot): {
  hostIp: string
  localPort: number
  modelId: string
  connectCmd: string
  omhCmd: string
  fullText: string
} {
  const hostIp =
    cfg.bindMode === "lan"
      ? tel.lanIp && tel.lanIp !== "127.0.0.1"
        ? tel.lanIp
        : tel.tailscaleIp || "YOUR_SERVER_IP"
      : tel.tailscaleIp || (tel.lanIp !== "127.0.0.1" ? tel.lanIp : "YOUR_SERVER_IP")
  const localPort = tel.serverPort || cfg.port || 8098
  const modelId = tel.loadedModelId || "qwen3.8-27b-iq3r-s-v4"
  const reasoningFlag = needsMediumReasoning(modelId) ? " --reasoning medium" : ""
  const pinArg = tel.tunnelPublicLine || "<HOST_VALLUM_PIN>"
  const connectCmd = `empyrean-tui tunnel connect ${hostIp}:9443 --peer "${pinArg}" --listen 127.0.0.1:${localPort}`
  const omhCmd = `hermes chat --provider custom --base-url http://127.0.0.1:${localPort}/v1 --api-key ${cfg.apiKey || "local"} -m ${modelId}${reasoningFlag}`
  return {
    hostIp,
    localPort,
    modelId,
    connectCmd,
    omhCmd,
    fullText: `${connectCmd}\n${omhCmd}`,
  }
}

export function launchVallumPairing(
  st: NetworkState,
  cfg: RadTuiUserConfig,
  tel: TelemetrySnapshot,
  onRedraw: () => void,
): void {
  if (st.vallumRunning) return
  if (cfg.vallum.mode === "tailnet-direct") {
    st.notice = "Switch [m] Vallum Mode to vallum-lan / vallum-offer / vallum-join first."
    return
  }
  if (!tel.vallumAvailable) {
    st.vallumLogs = [
      "vallum-demo is not installed on this workstation yet.",
      "When ready, install from GitHub with Rust Cargo:",
      "  cargo install --git https://github.com/KidIkaros/vallum-protocol vallum-demo",
    ]
    st.notice = "Install vallum-demo first (command shown below)."
    return
  }

  const args: string[] = []
  if (cfg.vallum.mode === "vallum-lan") {
    args.push("offer", "--lan")
  } else if (cfg.vallum.mode === "vallum-offer") {
    if (!cfg.vallum.rendezvousAddr.trim()) {
      st.notice = "Press [e] to set your Rendezvous server IP:port first."
      return
    }
    args.push("offer", "--rendezvous", cfg.vallum.rendezvousAddr.trim())
    if (cfg.vallum.advertiseAddr.trim()) args.push("--advertise", cfg.vallum.advertiseAddr.trim())
  } else {
    if (!cfg.vallum.rendezvousAddr.trim() || !cfg.vallum.phrase.trim()) {
      st.notice = "Set both Rendezvous address and 3-word pairing phrase first."
      return
    }
    args.push("join", "--rendezvous", cfg.vallum.rendezvousAddr.trim(), "--phrase", cfg.vallum.phrase.trim())
  }

  st.vallumRunning = true
  st.vallumLogs = [`$ ${cfg.vallum.binPath || "vallum-demo"} ${args.join(" ")}`]
  const child = spawn(cfg.vallum.binPath || "vallum-demo", args, { stdio: ["ignore", "pipe", "pipe"] })
  st.vallumChild = child
  const pump = (buf: Buffer) => {
    for (const line of buf.toString("utf8").split("\n")) {
      if (line.trim()) st.vallumLogs.push(line)
    }
    onRedraw()
  }
  child.stdout?.on("data", pump)
  child.stderr?.on("data", pump)
  child.on("error", (err: Error) => {
    st.vallumRunning = false
    st.vallumChild = null
    st.vallumLogs.push(`vallum-demo failed to start: ${err.message}`)
    onRedraw()
  })
  child.on("close", (rc) => {
    st.vallumRunning = false
    st.vallumChild = null
    st.vallumLogs.push(`vallum-demo finished (exit ${rc ?? 1})`)
    onRedraw()
  })
}

export function renderNetworkView(
  frame: Frame,
  rect: Rect,
  st: NetworkState,
  tel: TelemetrySnapshot,
  cfg: RadTuiUserConfig,
  onSelectAccess: (choice: string) => void,
  onConfigDirty: () => void,
  ui?: {
    onAction?: (id: string) => boolean
    onDialogKey?: (key: { name: string; ctrl?: boolean }) => boolean
  },
): void {
  if (st.subview === "vallum") {
    const hasNativeRadcore = Boolean(findRadcoreBin()) || Boolean(tel.tunnelPublicLine)
    const showLog = st.vallumLogs.length > 0
    const [topRect, cmdRect, logRect] = split(rect, "rows", [10, 8, -1], 1)

    if (topRect) {
      const inner = drawBox(frame.cells, topRect, {
        border: "rounded",
        title: " Vallum Post-Quantum Tunnel (KidIkaros/vallum-protocol · 0x0007) ",
        style: frame.styles.style(frame.theme.info),
        titleStyle: frame.styles.style({ ...frame.theme.info, bold: true }),
      })
      const w = Math.max(16, inner.columns - 2)
      let y = inner.y
      /* the aegis pulse: a session established within the last few seconds is a security
       * moment — the post-quantum handshake made visible. freshness lives in the data
       * itself (last_session_unix), so the pulse needs no timers and no view state. */
      const sessionFresh = Boolean(
        tel.tunnelLastSessionUnix && Date.now() / 1000 - tel.tunnelLastSessionUnix < 8,
      )
      const pulseStyle = { fg: tokens.aegis, bold: true }
      text(
        frame,
        inner.x + 1,
        y++,
        truncate(
          hasNativeRadcore
            ? `Native empyrean-mesh PQC: ${tel.tunnelRunning ? `● RUNNING (${tel.tunnelListenAddr} -> ${tel.tunnelTargetAddr})` : "○ STANDBY (press [s] to start server)"}${sessionFresh ? "  ◆ handshake" : ""}`
            : tel.vallumAvailable
              ? "vallum-demo: Installed and ready"
              : "vallum-protocol native tunnel offline (build empyrean-mesh)",
          w,
        ),
        sessionFresh ? pulseStyle : tel.tunnelRunning ? frame.theme.success : hasNativeRadcore ? frame.theme.primary : frame.theme.warning,
      )
      if (tel.tunnelLastAttestedPin) {
        text(
          frame,
          inner.x + 1,
          y++,
          truncate(
            `Mesh Sessions: ${tel.tunnelSessionsTotal ?? 0} total · ${tel.tunnelSessionsActive ?? 0} active · last attested ◆${pinprint(tel.tunnelLastAttestedPin)}`,
            w,
          ),
          sessionFresh ? pulseStyle : ({ fg: tokens.aegis } as never),
        )
      }
      text(
        frame,
        inner.x + 1,
        y++,
        truncate(`Crypto Suite: ${tel.tunnelSuite || cfg.vallum.suite} (decaf448 + sntrup761 + HQC-128)`, w),
        frame.theme.muted,
      )
      text(
        frame,
        inner.x + 1,
        y++,
        truncate(`This Node Pin: ${formatShortVallumPin(tel.tunnelPublicLine)} ([y] copy full)`, w),
        frame.theme.info,
      )
      text(
        frame,
        inner.x + 1,
        y++,
        truncate(`Authorized Peers: ${tel.tunnelAuthorizedPeers ?? 0} allowed ([p] add remote peer pin)`, w),
        frame.theme.selected,
      )
      if (y < inner.y + inner.rows) {
        const primaryEnd = renderSemanticButtonRow(
          frame,
          { x: inner.x + 1, y, columns: Math.min(34, w), rows: 1 },
          [{
            id: "vallum-toggle-server",
            label: "[s] Start/Stop PQC Server",
            disabled: !ui?.onAction,
            onPress: () => ui?.onAction?.("vallum-serve"),
          }],
          { compact: true, gap: 1 },
        )
        const controlsEnd = renderSemanticButtonRow(
          frame,
          { x: primaryEnd + 1, y, columns: Math.max(0, inner.x + 1 + w - primaryEnd - 1), rows: 1 },
          [
            { id: "vallum-add-peer", label: "p peer", disabled: !ui?.onAction, onPress: () => ui?.onAction?.("vallum-peer") },
            { id: "vallum-copy-cmd", label: "y copy", disabled: !ui?.onAction, onPress: () => ui?.onAction?.("vallum-copy") },
            { id: "vallum-cycle-mode", label: `m mode:${cfg.vallum.mode}`, disabled: !ui?.onAction, onPress: () => ui?.onAction?.("vallum-mode") },
            { id: "vallum-edit-rendezvous", label: "e rendezvous", disabled: !ui?.onAction, onPress: () => ui?.onAction?.("vallum-edit-rendezvous") },
            { id: "vallum-back-access", label: "v back", disabled: !ui?.onAction, onPress: () => ui?.onAction?.("vallum-back") },
          ],
          { compact: true, gap: 1 },
        )
        renderButtonRowSuffix(frame, controlsEnd + 1, y, inner.x + 1 + w, st.notice || "")
        y++
      }
      if (y < inner.y + inner.rows && st.notice) {
        text(frame, inner.x + 1, y, truncate(st.notice, w), frame.theme.warning)
      }
    }

    if (cmdRect) {
      const vCopy = getVallumCopyCommand(cfg, tel)
      const displayConnectCmd = `empyrean-tui tunnel connect ${vCopy.hostIp}:9443 --peer "$(empyrean-tui tunnel status --pin-only)" --listen 127.0.0.1:${vCopy.localPort}`
      const fallbackCmd = buildVallumBridgeCommand(cfg.vallum, cfg.port, tel.tailscaleIp || getDisplayHost(cfg.bindMode, tel))
      const spec: Spec = {
        root: "v-cmd",
        elements: {
          "v-cmd": {
            type: "CodeBlock",
            props: {
              title: "Second Workstation Command (End-to-End Post-Quantum Encrypted)",
              code: hasNativeRadcore
                ? `# 1. On host, copy pin: [y] or 'empyrean-tui tunnel status --pin-only'\n# 2. On remote workstation:\n${displayConnectCmd}\n# 3. Point OMH at localhost:\n${vCopy.omhCmd}`
                : fallbackCmd,
            },
          },
        },
      }
      renderGenUiSpec({ spec, store: createStateStore({}), frame, rect: cmdRect })
    }

    if (logRect && showLog) {
      const inner = drawBox(frame.cells, logRect, {
        border: "rounded",
        title: " Vallum Output ",
        style: frame.styles.style(frame.theme.border),
      })
      ScrollArea.Root(
        frame,
        { id: "vallum-sub-log", label: "Vallum Output", total: st.vallumLogs.length, stickToEnd: true, lines: st.vallumLogs },
        (area) => ScrollArea.Viewport(area, { ...inner, x: inner.x + 1, columns: Math.max(1, inner.columns - 2) }),
      )
    }

    if (st.editingField !== "none") {
      const field = st.editingField
      const title = field === "rendezvous" ? " Vallum Rendezvous Address " : " Vallum Pairing Phrase "
      const value = field === "rendezvous" ? cfg.vallum.rendezvousAddr : cfg.vallum.phrase
      const setValue = (next: string) => {
        if (field === "rendezvous") cfg.vallum.rendezvousAddr = next
        else cfg.vallum.phrase = next
        onConfigDirty()
      }
      Dialog.Root(
        frame,
        {
          id: `vallum-edit-${field}`,
          title,
          open: true,
          dismissible: true,
          onOpenChange: (open) => {
            if (!open) st.editingField = "none"
          },
          keys: (key) => {
            if (key.name === "escape") {
              st.editingField = "none"
              return true
            }
            return false
          },
        },
        (dlg) =>
          Dialog.Content(
            dlg,
            {
              x: Math.max(3, Math.floor((frame.rect.columns - 66) / 2)),
              y: Math.max(3, Math.floor((frame.rect.rows - 8) / 2)),
              columns: Math.min(66, frame.rect.columns - 6),
              rows: 8,
            },
            (part) => {
              const pr = part.rect
              text(
                frame,
                pr.x + 1,
                pr.y,
                field === "rendezvous" ? "Rendezvous host:port (blank means direct LAN):" : "Shared pairing phrase:",
                frame.theme.info,
              )
              Input.Root(
                frame,
                {
                  id: `vallum-${field}-input`,
                  label: title.trim(),
                  value,
                  placeholder: field === "rendezvous" ? "example.ts.net:9443" : "three random words",
                  onValueChange: setValue,
                  onSubmit: () => {
                    st.editingField = "none"
                  },
                },
                (root) => Input.Field(root, { x: pr.x + 1, y: pr.y + 1, columns: Math.max(12, pr.columns - 2), rows: 1 }),
              )
              renderSemanticButtonRow(
                frame,
                { x: pr.x + 1, y: pr.y + 3, columns: Math.max(10, pr.columns - 2), rows: 1 },
                [
                  { id: `vallum-${field}-save`, label: "Save", onPress: () => (st.editingField = "none") },
                  { id: `vallum-${field}-cancel`, label: "Cancel", onPress: () => (st.editingField = "none") },
                ],
                { compact: false, gap: 1 },
              )
              text(frame, pr.x + 26, pr.y + 3, "Enter/Esc also close", frame.theme.muted)
            },
          ),
      )
    }

    if (st.vallumPeerInputOpen) {
      Dialog.Root(
        frame,
        {
          id: "vallum-peer-pin-dialog",
          title: " Authorize Remote Vallum Peer Pin ",
          open: st.vallumPeerInputOpen,
          onOpenChange: (open) => (st.vallumPeerInputOpen = open),
          keys: (key) => {
            if (key.name === "escape") {
              st.vallumPeerInputOpen = false
              return true
            }
            return false
          },
        },
        (dlg) =>
          Dialog.Content(
            dlg,
            {
              x: Math.max(3, Math.floor((frame.rect.columns - 66) / 2)),
              y: Math.max(3, Math.floor((frame.rect.rows - 8) / 2)),
              columns: Math.min(66, frame.rect.columns - 6),
              rows: 8,
            },
            (part) => {
              const pr = part.rect
              text(frame, pr.x + 1, pr.y, "Paste peer pin (vallum1:0007:...):", frame.theme.info)
              Input.Root(
                frame,
                {
                  id: "vallum-peer-pin-input",
                  label: "Peer Pin",
                  value: st.vallumPeerInput,
                  placeholder: "vallum1:0007:<hex>",
                  onValueChange: (val) => (st.vallumPeerInput = val),
                  onSubmit: () => {
                    void submitVallumPeerPin(st)
                  },
                },
                (root) => Input.Field(root, { x: pr.x + 1, y: pr.y + 1, columns: Math.max(12, pr.columns - 2), rows: 1 }),
              )
              renderSemanticButtonRow(
                frame,
                { x: pr.x + 1, y: pr.y + 3, columns: Math.max(10, pr.columns - 2), rows: 1 },
                [
                  { id: "vallum-peer-allow", label: "Allow Peer", onPress: () => void submitVallumPeerPin(st) },
                  { id: "vallum-peer-cancel", label: "Cancel", onPress: () => (st.vallumPeerInputOpen = false) },
                ],
                { compact: false, gap: 1 },
              )
              text(frame, pr.x + 28, pr.y + 3, "Enter/Esc also work", frame.theme.muted)
            },
          ),
      )
    }
    return
  }

  if (st.subview === "keys") {
    renderKeyringView(frame, rect, st.keyring, cfg, ui)
    return
  }

  // Primary "Share & Tunnel" view
  const [listRect, detailsRect] = split(rect, "rows", [7, -1], 1)
  if (!listRect || !detailsRect) return
  const [detailContentRect, detailActionsRect] = split(detailsRect, "rows", [-1, 1], 0)

  const renderAccessActions = () => {
    if (!detailActionsRect) return
    const primaryLabel = st.selectedChoice === "vallum" ? "Open Vallum" : tel.serverRunning ? "Apply Access" : "Choose Access"
    const primaryEnd = renderSemanticButtonRow(
      frame,
      { x: detailActionsRect.x + 1, y: detailActionsRect.y, columns: Math.min(18, detailActionsRect.columns - 2), rows: 1 },
      [{
        id: "network-apply-access",
        label: primaryLabel,
        disabled: !st.selectedChoice,
        onPress: () => onSelectAccess(st.selectedChoice),
      }],
      { compact: false, gap: 1 },
    )
    renderSemanticButtonRow(
      frame,
      { x: primaryEnd + 1, y: detailActionsRect.y, columns: Math.max(0, detailActionsRect.x + detailActionsRect.columns - primaryEnd - 2), rows: 1 },
      [
        { id: "network-test-api", label: "t test API", disabled: !ui?.onAction, onPress: () => ui?.onAction?.("net-test") },
        { id: "network-copy-omh", label: "y copy OMH", disabled: !ui?.onAction, onPress: () => ui?.onAction?.("net-copy") },
        { id: "network-open-vallum", label: "v vallum PQC", disabled: !ui?.onAction, onPress: () => ui?.onAction?.("net-vallum") },
        { id: "network-api-key", label: "k keys", disabled: !ui?.onAction, onPress: () => ui?.onAction?.("net-key") },
      ],
      { compact: true, gap: 1 },
    )
  }

  const hasNativeTunnel = Boolean(findRadcoreBin()) || Boolean(tel.tunnelPublicLine)
  const choices = [
    {
      value: "lan",
      label: `• Home LAN (Recommended)${cfg.bindMode === "lan" ? "  (Active)" : ""}  — http://${tel.lanIp}:${cfg.port}/v1`,
    },
    {
      value: "vallum",
      label: `• Vallum PQC Tunnel (0x0007)  — ${
        tel.tunnelRunning
          ? `Running (${tel.tunnelListenAddr})`
          : hasNativeTunnel
            ? "Ready (decaf448 + sntrup761 + HQC-128)"
            : "Install empyrean-mesh"
      }`,
    },
    {
      value: "tailnet",
      label: `• Tailscale Tailnet${cfg.bindMode === "tailnet" ? "  (Active)" : ""}  — ${
        tel.tailscaleOnline ? `http://${tel.tailscaleIp}:${cfg.port}/v1` : "Tailscale offline"
      }`,
    },
    {
      value: "localhost",
      label: `• This Computer Only${cfg.bindMode === "localhost" ? "  (Active)" : ""}  — Private (127.0.0.1:${cfg.port})`,
    },
  ]

  const listTitle = tel.serverRunning
    ? " Network Access (Enter/Double-click Applies & Rebinds) "
    : " Step 1 of 2: Who Should Reach Your API? (Enter/Double-click) "

  const listInner = drawBox(frame.cells, listRect, {
    border: "rounded",
    title: listTitle,
    style: frame.styles.style(frame.theme.border),
    titleStyle: frame.styles.style({ ...frame.theme.primary, bold: true }),
  })
  Listbox.Root(
    frame,
    {
          typeahead: false,
      id: "network-choices",
      label: "Network Access",
      items: choices,
      highlighted: st.selectedChoice,
      value: st.selectedChoice,
      activation: "manual",
      onHighlight: (val) => (st.selectedChoice = val),
      onValueChange: (val, details) => {
        st.selectedChoice = val
        if (shouldActivateListValue(st, `access:${val}`, details)) onSelectAccess(val)
      },
    },
    (root) => Listbox.Content(root, { ...listInner, x: listInner.x + 1, columns: Math.max(1, listInner.columns - 2) }),
  )

  const {
    hermesCmd,
    curlCmd,
    openAiBaseUrl,
    anthropicMessagesUrl,
    dashboardUrl,
    portlessBaseUrl,
    httpsTailnetBaseUrl,
    bindWarning,
    isRemoteReachable,
  } = getRemoteCopyCommand(
    cfg,
    tel,
  )
  const peersSummary =
    tel.tailscalePeers.length > 0
      ? tel.tailscalePeers
          .filter((p) => p.name !== "localhost")
          .slice(0, 2)
          .map((p) => `${p.name} (${p.online ? "online" : "offline"})`)
          .join(", ") || `${tel.tailscalePeers.length} peer(s)`
      : "none online"

  if (!tel.serverRunning) {
    const setupSpec: Spec = {
      root: "share-setup-root",
      elements: {
        "share-setup-root": {
          type: "Stack",
          props: { direction: "vertical", gap: 1 },
          children: ["share-setup-status", "share-next-step"],
        },
        "share-setup-status": {
          type: "Panel",
          props: {
            title: "Not Serving Yet — Ready to Configure",
            tone: "warning",
          },
          children: ["share-setup-kv"],
        },
        "share-setup-kv": {
          type: "KeyValueList",
          props: {
            items: [
              { key: "Server", value: "Stopped (no model loaded yet)" },
              {
                key: "Tailscale",
                value: tel.tailscaleOnline ? `${tel.tailscaleHost} (${tel.tailscaleIp}) · Peers: ${peersSummary}` : "Offline",
              },
              { key: "Home LAN IP", value: tel.lanIp },
              {
                key: "API Password",
                value: cfg.apiKey ? `${cfg.apiKey} ([k] keys)` : "None ([k] keys — mint server-side)",
              },
            ],
          },
        },
        "share-next-step": {
          type: "AlertBanner",
          props: {
            title: "Next Step",
            message:
              "Highlight Tailscale Tailnet or Home Network above, then press Enter/double-click, or use the Choose Access button below — you will be taken straight to Pick a Model.",
            severity: "info",
          },
        },
      },
    }
    renderGenUiSpec({ spec: setupSpec, store: createStateStore({}), frame, rect: detailContentRect ?? detailsRect, idPrefix: "network-setup" })
    renderAccessActions()
    return
  }

  const localhostOnly = tel.serverHost === "127.0.0.1" && (!httpsTailnetBaseUrl || cfg.bindMode !== "tailnet")
  const panelTitle = localhostOnly
    ? "Running Locally Only (127.0.0.1) — Select Tailscale or LAN Above to Share"
    : isRemoteReachable
      ? "● Live & Reachable — Paste OpenAI URL into 'hermes model'"
      : "Endpoints, Security & Live Self-Test"
  const cmdTitle = localhostOnly
    ? "Local Only Right Now (Pick Tailscale or Home LAN Above to Expose)"
    : "Run on Second Workstation OMH ([y] copies command)"

  const spec: Spec = {
    root: "share-root",
    elements: {
      "share-root": {
        type: "Stack",
        props: { direction: "vertical", gap: 1 },
        children: ["share-status", "share-cmds"],
      },
      "share-status": {
        type: "Panel",
        props: {
          title: panelTitle,
          tone: st.rebindMessage
            ? "warning"
            : localhostOnly || (isRemoteReachable && !cfg.apiKey)
              ? "warning"
              : isRemoteReachable
                ? "success"
                : "primary",
        },
        children: ["share-kv"],
      },
      "share-kv": {
        type: "KeyValueList",
        props: {
          items: [
            {
              key: "OpenAI / Hermes",
              value: portlessBaseUrl ? `${openAiBaseUrl}  (${portlessBaseUrl})` : openAiBaseUrl,
            },
            { key: "Anthropic API", value: anthropicMessagesUrl },
            { key: "Web Dashboard", value: dashboardUrl },
            {
              key: "Tailscale Direct",
              value: tel.tailscaleOnline
                ? `http://${tel.tailscaleIp}:${tel.serverPort || cfg.port}/v1${httpsTailnetBaseUrl ? ` (HTTPS: ${httpsTailnetBaseUrl})` : ""} · ${peersSummary}`
                : "Offline",
            },
            ...(cfg.bindMode === "lan"
              ? [
                  {
                    key: "Firewall (LAN)",
                    value: `If remote PC times out: sudo ufw allow from ${deriveLanSubnet(tel.lanIp)} to any port ${tel.serverPort || cfg.port} proto tcp`,
                  },
                ]
              : []),
            {
              key: "API Password",
              value: cfg.apiKey
                ? `${cfg.apiKey}  ([k] keys · env RADIANCE_API_KEY)`
                : isRemoteReachable
                  ? "NONE — endpoint is OPEN to the network, anyone on it can use this GPU ([k] keys — mint one)"
                  : "None  ([k] keys — mint before sharing)",
            },
            {
              key: "API Self-Test",
              value: st.rebindMessage
                ? st.rebindMessage
                : st.apiTestRunning
                  ? "Running /health, /v1/models & 1-shot reply..."
                  : st.apiTestLine || bindWarning || "Press [t] to verify /health, /v1/models & live reply",
            },
          ],
        },
      },
      "share-cmds": {
        type: "CodeBlock",
        props: {
          title: cmdTitle,
          code: `${curlCmd}\n${hermesCmd}`,
        },
      },
    },
  }
  renderGenUiSpec({ spec, store: createStateStore({}), frame, rect: detailContentRect ?? detailsRect, idPrefix: "network-live" })
  renderAccessActions()
}
