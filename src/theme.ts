/* Empyrean design tokens — the single source of truth for the product's visual identity.
 *
 * The palette spans terminal and web: ember is the signature heat accent, aegis is reserved
 * for cryptographic/security states (pin fingerprints, vallum handshakes, tunnel status),
 * stone is muted support. Terminal output uses 24-bit truecolor — kitty-grade terminals are
 * the production surface — with the semantic name doing the work, never raw escapes inline.
 *
 * Consulted palette (qwen38 design consultation 2026-12-18); destructive deliberately shifted
 * toward crimson so failure never reads as brand-colored. */

export const tokens = {
  /** The signature heat accent — primary actions, focus, brand moments. */
  ember: "#FF6B35",
  /** A softer ember for large fills and gradients where full-strength would shout. */
  emberSoft: "#FFB59E",
  /** Cryptographic and security states ONLY: pins, handshakes, tunnel health. Never decorative. */
  aegis: "#4C7EF3",
  /** Muted support text — hints, placeholders, secondary labels. */
  stone: "#8A8D93",
  /** Success — kept slightly cool so it never competes with ember. */
  verdant: "#4ADE80",
  /** Attention without failure. */
  flare: "#FACC15",
  /** Failure — crimson-shifted so it never reads as ember. */
  crimson: "#F43F5E",
  /** Cool neutral information. */
  glacial: "#7DD3FC",
} as const

/** truecolor foreground escape for CLI output; the interactive TUI consumes hex directly. */
export function fg(hex: string): string {
  const r = parseInt(hex.slice(1, 3), 16)
  const g = parseInt(hex.slice(3, 5), 16)
  const b = parseInt(hex.slice(5, 7), 16)
  return `\x1b[38;2;${r};${g};${b}m`
}

/* Status glyphs — one vocabulary across TUI, CLI, logs and dashboard. Never spell out
 * what a glyph already says. */
export const glyphs = {
  active: "\u25CF", // ● resident, serving, established
  idle: "\u25CB", // ○ present but inactive
  connecting: "\u25CC", // ◌ in progress — handshake, warmup, download
  error: "\u2715", // ✕ failed
  pass: "\u2713", // ✓ check passed
  pin: "\u25C6", // ◆ identity/pinprint marker
} as const

/* The pinprint — machine identity made visible. Four hex characters of the vallum pin
 * fingerprint, always aegis-colored: the product's security posture worn on the surface. */
export function pinprint(fingerprint: string): string {
  return fingerprint.replace(/[^0-9a-fA-F]/g, "").slice(0, 4).toUpperCase()
}

/* The flame divider — section separator in CLI and wizard flows. Rendered as an ember
 * gradient fading to stone at the edges: the closest a terminal gets to a web gradient rule. */
export function flameDivider(width: number, label = ""): string {
  const core = "~*~"
  const inner = Math.max(4, width - (label ? label.length + 2 : 0))
  const half = Math.floor((inner - core.length) / 2)
  const mk = (n: number, shade: string) => shade + "\u2500".repeat(Math.max(0, n))
  const emberRun = Math.floor(half / 2)
  const fadeRun = half - emberRun
  const left = mk(emberRun, fg(tokens.ember)) + mk(fadeRun, fg(tokens.stone))
  const right = mk(fadeRun, fg(tokens.stone)) + mk(emberRun, fg(tokens.ember))
  const mid = label ? ` ${label} ` : fg(tokens.ember) + core
  return `${left}${mid}${right}\x1b[0m`
}

/* Empty-state flame — five lines, no color baked in (callers color per surface). */
export const emptyFlame = [
  "    )   ",
  "   )\\  ",
  "  ((_)  ",
  "  \\~\\   ",
  "   \u2528   ",
] as const
