/* Mesh pairing — the pure logic of the mesh chapter. The interactive flow lives in
 * wizard.ts; everything here is testable without a terminal or a tunnel.
 *
 * Operational truths this encodes (all measured on the production mesh):
 * - a vallum public line is `vallum1:<suite-hex>:<hex>:<hex>` and with suite 0x0007 it is
 *   several KILOBYTES of hex — paste is the honest transport, so validation must be strict
 *   and failure messages must say exactly what was wrong with the paste.
 * - the connect unit embeds the host's full public line as --peer-pin; the endpoint ip is
 *   only a SEED — presence beacons take over endpoint discovery within seconds (VRL1).
 * - presence keys auto-provision through the tunnel itself; pairing is exactly: exchange
 *   public lines, write the units, start the services. */

import { existsSync, readFileSync, readdirSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

export interface VallumLine {
  suite: string
  partCount: number
  totalHexChars: number
  valid: boolean
  problem?: string
}

export function parseVallumLine(raw: string): VallumLine | null {
  const line = raw.trim()
  if (!line) return null
  const parts = line.split(":")
  if (parts[0] !== "vallum1") {
    return { suite: "", partCount: parts.length, totalHexChars: 0, valid: false, problem: "must start with vallum1 — copy the whole line" }
  }
  if (parts.length !== 4) {
    return { suite: parts[1] ?? "", partCount: parts.length, totalHexChars: 0, valid: false, problem: `has ${parts.length} colon-separated parts, needs 4 — the paste is probably truncated` }
  }
  const hex = parts.slice(2).join("")
  if (!/^[0-9a-fA-F]+$/.test(hex)) {
    return { suite: parts[1], partCount: 4, totalHexChars: hex.length, valid: false, problem: "contains non-hex characters — whitespace or a partial copy" }
  }
  if (hex.length < 64) {
    return { suite: parts[1], partCount: 4, totalHexChars: hex.length, valid: false, problem: `only ${hex.length} hex chars — the paste is truncated (suite 0x0007 lines are kilobytes long)` }
  }
  return { suite: parts[1], partCount: 4, totalHexChars: hex.length, valid: true }
}

export interface MeshState {
  hasIdentity: boolean
  peerCount: number
  publicLine: string | null
  serveUnitExists: boolean
  meshHome: string
}

export function meshState(meshHome = join(homedir(), ".config", "empyrean", "mesh"), unitDir = join(homedir(), ".config", "systemd", "user")): MeshState {
  const identityPath = join(meshHome, "vallum-identity.json")
  let publicLine: string | null = null
  let hasIdentity = false
  try {
    if (existsSync(identityPath)) {
      const parsed = JSON.parse(readFileSync(identityPath, "utf8"))
      if (typeof parsed.public_line === "string") {
        hasIdentity = true
        publicLine = parsed.public_line
      }
    }
  } catch { /* unreadable identity is treated as absent — the wizard verifies by use */ }
  let peerCount = 0
  try {
    const peersPath = join(meshHome, "vallum-peers.txt")
    if (existsSync(peersPath)) {
      peerCount = readFileSync(peersPath, "utf8").split("\n").filter((l) => l.trim().startsWith("vallum1:")).length
    }
  } catch { /* same posture */ }
  let serveUnitExists = false
  try {
    serveUnitExists = readdirSync(unitDir).some((f) => f === "empyrean-mesh.service")
  } catch { /* no unit dir at all */ }
  return { hasIdentity, peerCount, publicLine, serveUnitExists, meshHome }
}

/* unit rendering — mirrors the production shape exactly: Type=simple, Restart=on-failure,
 * WantedBy=default.target. the serve unit carries --mesh-attest; the connect unit carries
 * the host's full public line as --peer-pin, which is why pairing cannot skip the paste. */
export function renderServeUnit(meshBin: string, listen: string, target: string): string {
  return `[Unit]
Description=empyrean mesh — vallum PQ-encrypted bridge to the empyrean fleet
After=network-online.target

[Service]
Type=simple
ExecStart=${meshBin} tunnel serve --listen ${listen} --target ${target} --mesh-attest
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
`
}

export function renderConnectUnit(meshBin: string, seedEndpoint: string, hostLine: string, listen: string): string {
  return `[Unit]
Description=empyrean mesh — vallum PQ tunnel to the empyrean fleet
After=network-online.target

[Service]
Type=simple
ExecStart=${meshBin} tunnel connect ${seedEndpoint} --peer-pin "${hostLine}" --listen ${listen}
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
`
}

export function isValidEndpoint(raw: string): boolean {
  const m = raw.trim().match(/^([a-zA-Z0-9._-]+):(\d{2,5})$/)
  if (!m) return false
  const port = Number(m[2])
  return port >= 1 && port <= 65535
}
