/* Sakuga VFX bridge: anime spring/impact effects for Empyrean's ordinary controls.
 *
 * The vendor core (src/vendor/sakuga-core.js, MIT, unmodified) draws every effect on one
 * canvas above the page and turns itself off under prefers-reduced-motion. This module
 * attaches those effects to real React controls through a `data-sakuga` attribute, and
 * retints the canvas palette to the dashboard's warm-paper / obsidian-amber theme. Every
 * helper is a no-op when the core is absent (unit tests), so controls keep working. */

interface SakugaPoint { x: number; y: number; w: number; h: number }
type Opts = Record<string, unknown>

interface SakugaPalette {
  fill: string
  shade: string
  shadeDeep: string
  line: string
  accent: string
  ink: string
  sfx: [string, string]
}

interface SakugaFX {
  version: number
  calm: boolean
  P: SakugaPalette
  applyTune: () => void
  at: (el: Element, fx?: number, fy?: number) => SakugaPoint
  burst: (x: number, y: number, o?: Opts) => void
  shards: (x: number, y: number, o?: Opts) => void
  ticks: (x: number, y: number, o?: Opts) => void
  puff: (x: number, y: number, o?: Opts) => void
  donut: (x: number, y: number, o?: Opts) => void
  sfx: (name: string, x: number, y: number, o?: Opts) => void
  slash: (x: number, y: number, o?: Opts) => void
  focusLines: (cx: number, cy: number, o?: Opts) => void
  smearTrail: (x: number, y: number, w: number, h: number, o?: Opts) => void
  wob: (x: number, y: number, o?: Opts) => void
  later: (ms: number, f: () => void) => void
}

declare global {
  interface Window { SakugaFX?: SakugaFX }
}

/* Mirrors the dashboard tokens in index.css: ember accent on warm paper in light mode,
 * warm amber on obsidian in dark mode. Two tones and a line, like the library's default. */
const PALETTE = {
  light: {
    fill: "#ffffff", shade: "#f1d9c2", shadeDeep: "#e2bc95", line: "#a5542a",
    accent: "#d9662a", ink: "#2b231c", sfx: ["#2b231c", "#ffffff"] as [string, string],
  },
  dark: {
    fill: "#fff6e8", shade: "#d59a4f", shadeDeep: "#a9712e", line: "#3a2a17",
    accent: "#f5a948", ink: "#1b140c", sfx: ["#fff6e8", "#1b140c"] as [string, string],
  },
}

function applyPalette(fx: SakugaFX) {
  const p = document.documentElement.classList.contains("dark") ? PALETTE.dark : PALETTE.light
  fx.applyTune() // clears the baked lettering cache so the new sfx colours take effect
  Object.assign(fx.P, p)
  const root = document.documentElement.style
  root.setProperty("--sk-ink", p.ink)
  root.setProperty("--sk-card", p.fill)
  root.setProperty("--sk-pri", p.accent)
  root.setProperty("--sk-acc", p.accent)
  root.setProperty("--sk-soft", p.shade)
}

/** Resolve a visible element into page coordinates for the effects layer. */
function live(el: Element | null): { fx: SakugaFX; c: SakugaPoint } | null {
  if (typeof window === "undefined" || !el) return null
  const fx = window.SakugaFX
  if (!fx || fx.calm) return null
  const r = el.getBoundingClientRect()
  if (r.width === 0 || r.height === 0) return null
  return { fx, c: fx.at(el) }
}

/** The click reaction for a button: impact for primary, slash for destructive, quieter
 * ticks/puffs for secondary and ghost controls, a photo-flash pop for copy actions, and a
 * splash tick for switches and tabs. */
export function sakugaButton(el: Element | null, kind: string) {
  const hit = live(el)
  if (!hit) return
  const { fx, c } = hit
  if (kind === "impact") {
    fx.burst(c.x, c.y, { r: 72, spikes: 15, life: 0.46 })
    fx.shards(c.x, c.y, { n: 7, speed: 230, size: 7, life: 0.8, arc: 6.28, grav: 300 })
    fx.ticks(c.x - c.w / 2 - 6, c.y, { dir: Math.PI, n: 2, r: 3, len: 14, life: 0.4 })
    fx.ticks(c.x + c.w / 2 + 6, c.y, { dir: 0, n: 2, r: 3, len: 14, life: 0.4 })
    fx.sfx("don", c.x + 10, c.y - c.h / 2 - 38, { size: 104, rot: -0.12, life: 0.95 })
    fx.later(160, () => fx.donut(c.x + 34, c.y - 30, { r: 18, vx: 22, vy: -40, life: 1.05 }))
  } else if (kind === "danger") {
    fx.slash(c.x, c.y, { len: 84, ang: -0.55, life: 0.36, thick: 13 })
    fx.ticks(c.x + c.w / 2, c.y - c.h / 2, { dir: -0.7, n: 3, r: 4, len: 14, fan: 0.4, life: 0.42 })
    fx.shards(c.x, c.y, { n: 4, speed: 180, size: 6, life: 0.7, arc: 5 })
    fx.sfx("don", c.x + 6, c.y - c.h / 2 - 34, { size: 92, rot: -0.1, life: 0.9 })
  } else if (kind === "minor") {
    fx.ticks(c.x + c.w / 2 - 2, c.y - c.h / 2 - 2, { dir: -0.85, n: 3, r: 3, len: 12, fan: 0.36, life: 0.45 })
    fx.wob(c.x - c.w / 2 - 5, c.y, { dir: -1, r: 8, life: 0.3 })
    fx.puff(c.x + c.w / 2 - 4, c.y + c.h / 2, { size: 7, n: 3, vx: 14, vy: -8, life: 0.45 })
  } else if (kind === "copy") {
    fx.burst(c.x, c.y, { r: 42, spikes: 11, life: 0.36 })
    fx.ticks(c.x, c.y - c.h / 2 - 4, { dir: -Math.PI / 2, n: 3, r: 3, len: 12, fan: 0.5, life: 0.4 })
    fx.shards(c.x, c.y, { n: 3, speed: 150, size: 5, life: 0.6, arc: 5 })
    fx.sfx("kasha", c.x + 4, c.y - c.h / 2 - 26, { size: 58, rot: -0.08, life: 0.8 })
  } else if (kind === "toggle") {
    fx.ticks(c.x + c.w / 2, c.y - c.h / 2 - 3, { dir: -0.9, n: 3, r: 3, len: 12, fan: 0.4, life: 0.4 })
    fx.puff(c.x, c.y + c.h / 2 + 4, { size: 8, n: 3, vx: 10, vy: -10, life: 0.5 })
    fx.sfx("kachi", c.x + 14, c.y - c.h / 2 - 26, { size: 46, rot: -0.06, life: 0.7 })
  } else if (kind === "tab") {
    fx.ticks(c.x, c.y - c.h / 2 - 2, { dir: -Math.PI / 2, n: 3, r: 2, len: 10, fan: 0.5, life: 0.35 })
  } else {
    fx.ticks(c.x + c.w / 2, c.y, { dir: 0, n: 2, r: 3, len: 10, life: 0.32 })
  }
}

/** A dialog opens with manga focus lines around the box and a small pop word. */
export function sakugaDialogIn(el: Element | null) {
  const hit = live(el)
  if (!hit) return
  const { fx, c } = hit
  fx.focusLines(c.x, c.y, {
    rx: c.w * 0.52, ry: c.h * 0.55, outer: Math.max(c.w, c.h) * 1.25 + 160, n: 40, life: 0.5,
  })
  fx.sfx("pon", c.x + c.w / 2 - 18, c.y - c.h / 2 - 12, { size: 60, rot: 0.08, life: 0.8 })
  fx.ticks(c.x, c.y - c.h / 2, { dir: -Math.PI / 2, n: 3, r: 4, len: 15, fan: 0.5, life: 0.4 })
}

/** The command palette pops open with screen-wide focus lines and a snap word. */
export function sakugaPaletteIn(el: Element | null) {
  const hit = live(el)
  if (!hit) return
  const { fx, c } = hit
  fx.focusLines(c.x, c.y, {
    rx: c.w * 0.5, ry: c.h * 0.45, outer: Math.max(innerWidth, innerHeight) * 0.7, n: 44, life: 0.48,
  })
  fx.sfx("bashi", c.x + c.w / 2 + 4, c.y - c.h / 2 - 18, { size: 70, rot: 0.1, life: 0.85 })
  fx.ticks(c.x - c.w / 2, c.y, { dir: Math.PI, n: 3, r: 4, len: 16, fan: 0.45, life: 0.4 })
}

/** A notice lands with a dry-brush smear and a hollow pop. */
export function sakugaNoticeIn(el: Element | null) {
  const hit = live(el)
  if (!hit) return
  const { fx, c } = hit
  fx.smearTrail(c.x, c.y, c.w, c.h, { dir: 1, tail: 90, travel: 36, life: 0.34 })
  fx.ticks(c.x - c.w / 2, c.y, { dir: Math.PI, n: 3, r: 3, len: 12, fan: 0.4, life: 0.4 })
  fx.sfx("pon", c.x + c.w / 2 - 8, c.y - c.h / 2 - 14, { size: 50, rot: 0.06, life: 0.75 })
}

let installed = false

/** Call once from main.tsx: theme the canvas palette, follow theme flips, and delegate
 * clicks on `[data-sakuga]` controls to their effects. Runs in capture so a control whose
 * own handler stops propagation still gets its reaction. */
export function installSakuga() {
  if (installed || typeof window === "undefined") return
  const fx = window.SakugaFX
  if (!fx) return
  installed = true
  applyPalette(fx)
  new MutationObserver(() => applyPalette(fx)).observe(document.documentElement, {
    attributes: true, attributeFilter: ["class"],
  })
  document.addEventListener("click", (e) => {
    const target = e.target
    if (!(target instanceof Element)) return
    const host = target.closest("[data-sakuga]")
    if (!host) return
    if (host.getAttribute("aria-disabled") === "true" || host.hasAttribute("disabled")) return
    sakugaButton(host, host.getAttribute("data-sakuga") || "tick")
  }, true)
}
