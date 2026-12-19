/* The mesh session banner's pure logic — extracted from the component because the
 * dashboard's testing architecture reaches lib, not rendered components: the CRAP
 * audit (2026-12-18) read the component at CC 15 with 0% coverage, and the branches
 * were all in this arithmetic. The component keeps only motion and markup. */

/* The same 8-second window the TUI's network view uses: a handshake inside it reads
 * as "just now" on both surfaces. The duplication across repos is deliberate — the
 * window is a product semantic, not an implementation detail. */
export const MESH_FRESH_WINDOW_S = 8

export interface MeshSessionBook {
  total?: number
  active?: number
  last_established_unix?: number
  last_attested_pinprint?: string
}

export function meshFreshness(lastEstablishedUnix: number | undefined, nowUnix: number): { fresh: boolean; agoSeconds: number | null } {
  if (lastEstablishedUnix == null) return { fresh: false, agoSeconds: null }
  const ago = Math.max(0, Math.round(nowUnix - lastEstablishedUnix))
  return { fresh: nowUnix - lastEstablishedUnix < MESH_FRESH_WINDOW_S, agoSeconds: ago }
}

/* Compact relative time for the banner: seconds under a minute and a half, minutes
 * past that. Anything older reads as minutes — the banner is a freshness signal,
 * not a ledger; hours-old sessions say so by the absence of a pulse. */
export function formatAgo(seconds: number): string {
  if (seconds < 90) return `${seconds}s`
  return `${Math.round(seconds / 60)}m`
}

export function activeSessionLabel(active: number | undefined): string {
  if (!active) return "sessions"
  return `${active} active session${active === 1 ? "" : "s"}`
}
