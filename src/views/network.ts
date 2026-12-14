import { type ChildProcess, spawn } from "node:child_process"
import { randomBytes } from "node:crypto"
import { createStateStore, type Spec } from "@json-render/core"
import { drawBox, type Frame, Input, Listbox, type Rect, ScrollArea, split, text, truncate } from "tui"
import { type BindMode, type RadTuiUserConfig, type VallumMode } from "../config.ts"
import { renderGenUiSpec } from "../genui/renderer.ts"
import { buildEndpointInfo, buildVallumBridgeCommand, deriveLanSubnet, type TelemetrySnapshot } from "../system.ts"

export interface NetworkState {
  subview: "access" | "vallum"
  selectedChoice: string
  vallumLogs: string[]
  vallumRunning: boolean
  vallumChild: ChildProcess | null
  editingField: "none" | "rendezvous" | "phrase"
  notice: string
  apiTestLine: string
  apiTestRunning: boolean
  rebindMessage: string
}

export function createInitialNetworkState(bindMode: BindMode): NetworkState {
  return {
    subview: "access",
    selectedChoice: bindMode,
    vallumLogs: [],
    vallumRunning: false,
    vallumChild: null,
    editingField: "none",
    notice: "",
    apiTestLine: "",
    apiTestRunning: false,
    rebindMessage: "",
  }
}

export function cycleVallumMode(cfg: RadTuiUserConfig): VallumMode {
  const order: VallumMode[] = ["vallum-lan", "vallum-offer", "vallum-join", "tailnet-direct"]
  const next = order[(order.indexOf(cfg.vallum.mode) + 1) % order.length]!
  cfg.vallum.mode = next
  return next
}

export function toggleRandomApiKey(cfg: RadTuiUserConfig): string {
  cfg.apiKey = cfg.apiKey ? "" : `rad-${randomBytes(8).toString("hex")}`
  return cfg.apiKey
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
): void {
  if (st.subview === "vallum") {
    const showLog = st.vallumLogs.length > 0
    const [topRect, cmdRect, logRect] = split(rect, "rows", [10, 7, -1], 1)

    if (topRect) {
      const inner = drawBox(frame.cells, topRect, {
        border: "rounded",
        title: " Vallum Post-Quantum Tunnel (KidIkaros/vallum-protocol) ",
        style: frame.styles.style(frame.theme.info),
        titleStyle: frame.styles.style({ ...frame.theme.info, bold: true }),
      })
      const w = Math.max(16, inner.columns - 2)
      let y = inner.y
      text(
        frame,
        inner.x + 1,
        y++,
        truncate(
          tel.vallumAvailable
            ? "vallum-demo: Installed and ready"
            : "vallum-demo: Not installed yet (optional — Tailscale works directly today)",
          w,
        ),
        tel.vallumAvailable ? frame.theme.success : frame.theme.warning,
      )
      text(frame, inner.x + 1, y++, truncate(`Crypto Suite: ${cfg.vallum.suite}`, w), frame.theme.muted)
      text(frame, inner.x + 1, y++, truncate(`[m] Pairing Mode: ${cfg.vallum.mode}`, w), frame.theme.primary)

      text(frame, inner.x + 1, y, "Rendezvous Server:", st.editingField === "rendezvous" ? frame.theme.primary : frame.theme.muted)
      if (st.editingField === "rendezvous") {
        Input.Root(
          frame,
          {
            id: "vallum-rendezvous-input",
            label: "Rendezvous",
            value: cfg.vallum.rendezvousAddr,
            placeholder: "e.g. my-server:39199 (blank for --lan)",
            onValueChange: (val) => {
              cfg.vallum.rendezvousAddr = val
              onConfigDirty()
            },
            onSubmit: () => (st.editingField = "none"),
          },
          (root) => Input.Field(root, { x: inner.x + 20, y, columns: Math.max(10, w - 20), rows: 1 }),
        )
      } else {
        text(frame, inner.x + 20, y, truncate(cfg.vallum.rendezvousAddr || "(not needed in --lan mode)  [e] edit", w - 20), frame.theme.selected)
      }
      y++

      text(frame, inner.x + 1, y, "3-Word Phrase:", st.editingField === "phrase" ? frame.theme.primary : frame.theme.muted)
      if (st.editingField === "phrase") {
        Input.Root(
          frame,
          {
            id: "vallum-phrase-input",
            label: "Phrase",
            value: cfg.vallum.phrase,
            placeholder: "e.g. 71-globe-atlas",
            onValueChange: (val) => {
              cfg.vallum.phrase = val
              onConfigDirty()
            },
            onSubmit: () => (st.editingField = "none"),
          },
          (root) => Input.Field(root, { x: inner.x + 16, y, columns: Math.max(10, w - 16), rows: 1 }),
        )
      } else {
        text(frame, inner.x + 16, y, truncate(cfg.vallum.phrase || "(generated automatically on offer)  [w] edit", w - 16), frame.theme.selected)
      }
      y++
      if (y < inner.y + inner.rows) {
        text(
          frame,
          inner.x + 1,
          y,
          truncate(st.notice || "[m] Change mode   [r] Launch vallum-demo   [Esc] Back to Sharing", w),
          st.notice ? frame.theme.warning : frame.theme.info,
        )
      }
    }

    if (cmdRect) {
      const cmd = buildVallumBridgeCommand(cfg.vallum, cfg.port, tel.tailscaleIp)
      const spec: Spec = {
        root: "v-cmd",
        elements: {
          "v-cmd": {
            type: "CodeBlock",
            props: {
              title: "Command to Run",
              code: tel.vallumAvailable
                ? cmd
                : `${cmd}\n\n# Install vallum-demo if needed:\ncargo install --git https://github.com/KidIkaros/vallum-protocol vallum-demo`,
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
    return
  }

  // Primary "Share with Another Computer" view
  const [listRect, detailsRect] = split(rect, "rows", [6, -1], 1)
  if (!listRect || !detailsRect) return

  const choices = [
    {
      value: "lan",
      label: `Home Network (LAN)${cfg.bindMode === "lan" ? "  (Active)" : ""}  — http://${tel.lanIp}:${cfg.port}/v1`,
    },
    {
      value: "tailnet",
      label: `Tailscale Tailnet${cfg.bindMode === "tailnet" ? "  (Active)" : ""}  — ${
        tel.tailscaleOnline ? `http://${tel.tailscaleIp}:${cfg.port}/v1` : "Tailscale offline"
      }`,
    },
    {
      value: "localhost",
      label: `This Computer Only${cfg.bindMode === "localhost" ? "  (Active)" : ""}  — Private (127.0.0.1:${cfg.port})`,
    },
    ...(tel.vallumAvailable
      ? [
          {
            value: "vallum",
            label: "Vallum Post-Quantum Tunnel...  — Peer-to-peer pairing (KidIkaros/vallum-protocol)",
          },
        ]
      : []),
  ]

  const listTitle = tel.serverRunning
    ? " Network Access (Enter Applies & Rebinds Running Model) "
    : " Step 1 of 2: Who Should Reach Your API? (Enter -> Pick Model) "

  const listInner = drawBox(frame.cells, listRect, {
    border: "rounded",
    title: listTitle,
    style: frame.styles.style(frame.theme.border),
    titleStyle: frame.styles.style({ ...frame.theme.primary, bold: true }),
  })
  Listbox.Root(
    frame,
    {
      id: "network-choices",
      label: "Network Access",
      items: choices,
      highlighted: st.selectedChoice,
      value: st.selectedChoice,
      activation: "manual",
      onHighlight: (val) => (st.selectedChoice = val),
      onValueChange: (val) => {
        st.selectedChoice = val
        onSelectAccess(val)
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
                value: cfg.apiKey ? `${cfg.apiKey} ([k] clear)` : "None ([k] add password before starting)",
              },
            ],
          },
        },
        "share-next-step": {
          type: "AlertBanner",
          props: {
            title: "Next Step",
            message:
              "Highlight Tailscale Tailnet or Home Network above and press Enter — you will be taken straight to Pick a Model so Radiance starts serving on that address.",
            severity: "info",
          },
        },
      },
    }
    renderGenUiSpec({ spec: setupSpec, store: createStateStore({}), frame, rect: detailsRect })
    return
  }

  const localhostOnly = tel.serverHost === "127.0.0.1" && !httpsTailnetBaseUrl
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
          tone: st.rebindMessage ? "warning" : localhostOnly ? "warning" : isRemoteReachable ? "success" : "primary",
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
                ? `${cfg.apiKey}  ([k] clear · env RADIANCE_API_KEY)`
                : "None  ([k] generate before sharing)",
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
  renderGenUiSpec({ spec, store: createStateStore({}), frame, rect: detailsRect })
}
