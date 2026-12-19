/* empyrean init — the onboarding wizard. Chaptered, resumable, idempotent.
 *
 * Design lineage: qwen38 design consultation (2026-12-18) — the flow must end in OUTPUT,
 * not installation: the ceremony chapter is the emotional payoff, words from the user's
 * own GPU. Recovery philosophy: every chapter verifies rather than trusts; --resume skips
 * what verifiably completed. The aesthetic is the product's first impression: ember tokens,
 * flame dividers, in-place spinners — terminal-native motion, no web idioms. */

import { spawn } from "node:child_process"
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { basename, dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { confirm, multiselect, select, spinner, text } from "tui/prompt"
import { emptyFlame, fg, flameDivider, glyphs, tokens } from "../theme.ts"
import { probeGpu, probeHarnesses, probeToolchain, probeDiskGiB, scanForModels, tryExec, type DiscoveredModel, type GpuFact, type HarnessFact, type ToolchainFact } from "./probe.ts"
import { parseFleetYamlModels } from "../system.ts"
import { PATHS } from "../config.ts"
import { harnessWriters, endpointCard, type FleetEndpoint } from "./harnesses.ts"
import {
  bestPerKey,
  buildSubmission,
  fetchBoard,
  measureDecodeSeries,
  probeGfxArch,
  recordPrompted,
  shouldPrompt,
  surpassCheck,
  type LeaderboardState,
} from "../leaderboard.ts"
import { CHAPTER_ORDER, loadState, markComplete, remainingChapters, saveState, type ChapterId, type WizardState } from "./state.ts"
import { isValidEndpoint, meshState, parseVallumLine, renderConnectUnit, renderServeUnit } from "./mesh.ts"

const R = "\x1b[0m"
const B = "\x1b[1m"
const ember = (s: string) => `${fg(tokens.ember)}${s}${R}`
const aegis = (s: string) => `${fg(tokens.aegis)}${s}${R}`
const stone = (s: string) => `${fg(tokens.stone)}${s}${R}`
const verdant = (s: string) => `${fg(tokens.verdant)}${s}${R}`
const crimson = (s: string) => `${fg(tokens.crimson)}${s}${R}`
const bold = (s: string) => `${B}${s}${R}`

function banner(): void {
  console.log()
  console.log(ember(bold("  EMPYREAN")) + stone(" — local inference, post-quantum mesh, AMD hardware justice"))
  console.log(stone("  onboarding wizard — resumable at any point with ") + ember("empyrean-tui init --resume"))
  console.log()
}

function flame(label = ""): void {
  console.log(flameDivider(64, label))
}

function chapterHead(id: string, title: string): void {
  console.log()
  flame(title)
  console.log()
}

interface ChapterResult {
  ok: boolean
  /** set when the chapter cannot complete but the wizard may continue */
  skipped?: boolean
  note?: string
}

/* run a child interactively — output streams straight through, so builds feel alive */
/* The run context: state, repoRoot and yes are invariant across every chapter of one
 * wizard run, so they travel as one object. This replaced positional `yes` flags on five
 * chapter signatures — a flag arg is a function doing two things wearing a false name,
 * and `chapterModels(state, true)` at a call site says nothing. */
export interface WizardRun {
  state: WizardState
  repoRoot: string
  yes: boolean
}

function runLive(cmd: string, args: string[], opts: { cwd?: string } = {}): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { stdio: "inherit", cwd: opts.cwd })
    child.on("close", (code) => resolve(code ?? 1))
    child.on("error", () => resolve(1))
  })
}

/* ---------- chapter: preflight ---------- */

async function chapterPreflight(ctx: WizardRun): Promise<ChapterResult> {
  const { state } = ctx
  chapterHead("preflight", glyphs.pin + " preflight — reading the machine")
  const spin = spinner({ message: "scanning hardware, toolchain, and harnesses" })
  const gpu = probeGpu()
  const tc = probeToolchain()
  const harnesses = probeHarnesses()
  const diskGiB = probeDiskGiB(homedir())
  spin.stop("scan complete")

  const row = (ok: boolean | null, label: string, detail: string) => {
    const glyph = ok === null ? stone(glyphs.idle) : ok ? verdant(glyphs.pass) : crimson(glyphs.error)
    console.log(`  ${glyph}  ${bold(label.padEnd(24))} ${stone(detail)}`)
  }

  row(gpu.present, "AMD GPU", gpu.present ? `${gpu.model}${gpu.vramGiB ? ` · ${gpu.vramGiB} GiB` : ""}` : "none detected — empyrean is amd-only")
  if (gpu.present) {
    row(gpu.driver === "amdgpu", "kernel driver", gpu.driver ?? "amdgpu not bound")
    row(gpu.rocmVisible, "/dev/kfd", gpu.rocmVisible ? "compute node visible" : "missing — ROCm runtime cannot see the card")
  }
  row(tc.git, "git", tc.git ? "present" : "required")
  row(tc.cmake && tc.cc, "native toolchain", tc.cmake && tc.cc ? "cmake + compiler" : "needed for the native engine build")
  row(tc.rocm, "ROCm", tc.rocm ? "present — native build available" : "absent — engine build needs it (or the docker path)")
  row(tc.cargo, "cargo", tc.cargo ? "present — mesh bridge buildable" : "needed for empyrean-mesh")
  row((diskGiB ?? 0) >= 20, "disk", diskGiB === null ? "could not measure" : `${diskGiB} GiB free — models are large`)

  const detected = harnesses.filter((h) => h.detected)
  if (detected.length) {
    console.log()
    console.log(stone("  harnesses found on this machine:"))
    for (const h of detected) console.log(`    ${ember(glyphs.active)} ${h.name}`)
  }

  if (!gpu.present) {
    console.log()
    console.log(crimson("  empyrean serves AMD GPUs — without one there is nothing to tune for."))
    return { ok: false, note: "no amd gpu" }
  }
  state.facts.vramGiB = gpu.vramGiB
  state.facts.gpuModel = gpu.model
  return { ok: true }
}

/* ---------- chapter: engine ---------- */

function findEngineBinary(repoRoot: string): string | null {
  for (const name of ["empyrean", "radiance"]) {
    const p = join(repoRoot, "build", "bin", name)
    if (existsSync(p)) return p
  }
  return null
}

async function chapterEngine(ctx: WizardRun): Promise<ChapterResult> {
  const { state, repoRoot, yes } = ctx
  chapterHead("engine", glyphs.active + " engine — the inference server")
  const existing = findEngineBinary(repoRoot)
  if (existing) {
    const version = tryExec(existing, ["--version"], 5000)?.split("\n")[0] ?? ""
    console.log(`  ${verdant(glyphs.pass)}  engine already built: ${stone(existing)}`)
    if (version) console.log(`     ${stone(version.slice(0, 72))}`)
    state.facts.enginePath = existing
    return { ok: true }
  }
  console.log(stone("  no engine build found. two paths:"))
  console.log(`    ${ember("native")}  — build from source with cmake (needs ROCm; the production-proven path)`)
  console.log(`    ${ember("docker")}  — container image (no host ROCm needed; kernel driver only)`)
  const tc = probeToolchain()
  if (!tc.rocm) {
    console.log()
    console.log(stone("  ROCm is not installed on this host. the native build needs it;"))
    console.log(stone("  install with your distro's rocm packages, then re-run init --resume."))
  }
  const choice = yes ? "skip" : await select({
    message: "engine acquisition path?",
    items: [
      { value: "native", label: "native build (recommended)" },
      { value: "docker", label: "docker container" },
      { value: "skip", label: "skip for now — I will build it myself" },
    ],
  })
  if (choice === "skip") return { ok: false, skipped: true, note: "engine deferred" }
  if (choice === "docker") {
    console.log(stone(`  docker compose specs live in deploy/compose/ of the engine repo.`))
    console.log(stone(`  the wizard leaves container lifecycle to the operator — see deploy/compose/README.md`))
    return { ok: false, skipped: true, note: "docker path is manual" }
  }
  if (!tc.rocm) {
    console.log(crimson("  cannot native-build without ROCm. install it and re-run init --resume."))
    return { ok: false, note: "rocm missing" }
  }
  if (!existsSync(repoRoot)) {
    console.log(crimson(`  engine repo not found at ${repoRoot}`))
    console.log(stone("  clone it first, then re-run init --resume."))
    return { ok: false, note: "repo missing" }
  }
  console.log(stone(`  building in ${repoRoot} — this takes a while and streams live:`))
  const rc = await runLive("sh", ["-c", "cmake -B build -S . >/dev/null 2>&1 || cmake -B build -S .; cmake --build build -j --target empyrean 2>&1 | tail -20"], { cwd: repoRoot })
  const built = findEngineBinary(repoRoot)
  if (rc === 0 && built) {
    console.log(`  ${verdant(glyphs.pass)}  engine built: ${stone(built)}`)
    state.facts.enginePath = built
    return { ok: true }
  }
  console.log(crimson("  build did not produce the engine — the tail above is the diagnosis."))
  return { ok: false, note: "build failed" }
}

/* ---------- chapter: models ---------- */

function gib(bytes: number): string {
  return (bytes / 1024 ** 3).toFixed(1)
}

async function chapterModels(ctx: WizardRun): Promise<ChapterResult & { chosen?: DiscoveredModel[] }> {
  const { state, yes } = ctx
  chapterHead("models", glyphs.idle + " models — what do you already have")
  const spin = spinner({ message: "scanning drives for existing models" })
  const found = scanForModels([], undefined, 4)
  spin.stop(`${found.length} model artifact${found.length === 1 ? "" : "s"} found`)
  if (!found.length) {
    for (const line of emptyFlame) console.log(stone("  " + line))
    console.log()
    console.log(stone("  no models on the scanned drives. the hub has pre-built .rad containers;"))
    console.log(stone("  use ") + ember("empyrean-tui hub") + stone(" once the fleet is up, or place files and re-run init --resume."))
    return { ok: false, skipped: true, note: "nothing to adopt yet" }
  }
  const ready = found.filter((m) => m.form === "rad")
  const convertible = found.filter((m) => m.convertible)
  if (ready.length) {
    console.log(stone(`  ready .rad containers (${ready.length}):`))
    for (const m of ready.slice(0, 8)) {
      console.log(`    ${verdant(glyphs.active)} ${m.path.split("/").pop()} ${stone(`· ${gib(m.sizeBytes)} GiB`)}`)
    }
  }
  if (convertible.length) {
    console.log(stone(`  convertible weights (${convertible.length}):`))
    for (const m of convertible.slice(0, 8)) {
      console.log(`    ${ember(glyphs.connecting)} ${m.path.split("/").pop()?.slice(0, 44)} ${stone(`· ${m.form} · ${gib(m.sizeBytes)} GiB`)}`)
    }
    if (convertible.some((m) => m.form === "gguf")) {
      console.log(stone("  gguf truth: most convert only where the architecture ships an ftype plugin —"))
      console.log(stone("  safetensors checkpoints are the reliable conversion input."))
    }
  }
  if (!convertible.length) {
    return { ok: true, chosen: [] }
  }
  /* --yes never auto-converts, proven live 2026-12-18: the scan surfaces multi-gigabyte
   * artefacts (media libraries, hf caches) and conversion of quantised ggufs is usually
   * futile BY DESIGN — the converter refuses re-quantisation. the failures then blocked
   * every later chapter. conversion is an intentional act; --yes produces the working
   * baseline and reports what COULD be converted, interactively, later. */
  if (yes) {
    if (convertible.length) {
      console.log(stone(`  ${convertible.length} convertible artefact(s) noted — conversion is an intentional act:`))
      console.log(stone("  re-run ") + ember("empyrean-tui init") + stone(" interactively when you choose which."))
    }
    return { ok: true, chosen: [] }
  }
  const picks = await multiselect({
    message: "convert which weights into the fleet? (space to toggle, enter to confirm)",
    items: convertible.slice(0, 8).map((m) => ({
      value: m.path,
      label: `${m.path.split("/").pop()?.slice(0, 40)} (${m.form}, ${gib(m.sizeBytes)} GiB)`,
    })),
  })
  const chosen = convertible.filter((m) => (picks as string[]).includes(m.path))
  state.facts.selectedModels = chosen.map((m) => m.path)
  return { ok: true, chosen }
}

/* ---------- chapter: convert ---------- */

async function chapterConvert(chosen: DiscoveredModel[], ctx: WizardRun): Promise<ChapterResult> {
  const { repoRoot } = ctx
  chapterHead("convert", glyphs.connecting + " convert — packing weights into .rad")
  if (!chosen?.length) {
    console.log(stone("  nothing selected for conversion — skipping."))
    return { ok: true, skipped: true }
  }
  const convertBin = join(repoRoot, "build", "bin", "rad-convert")
  if (!existsSync(convertBin)) {
    console.log(crimson("  rad-convert not built — complete the engine chapter first."))
    return { ok: false, note: "converter missing" }
  }
  const outDir = join(homedir(), ".local", "share", "empyrean", "library")
  mkdirSync(outDir, { recursive: true })
  let converted = 0
  for (const m of chosen) {
    const base = (m.path.split("/").pop() ?? "model").replace(/\.(gguf|safetensors)$/i, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "")
    const out = join(outDir, `${base}.rad`)
    if (existsSync(out)) {
      console.log(`  ${verdant(glyphs.pass)} ${base}.rad already packed — skipping`)
      converted++
      continue
    }
    console.log(ember(`  packing ${m.path.split("/").pop()} → ${base}.rad`))
    /* the converter resolves its kernel/architecture plugins through RADIANCE_HOME —
     * /usr/local/share/radiance is the packaging default and does not exist on source
     * checkouts, which is every install today. the build tree's radiance_home is the truth. */
    const radHome = join(repoRoot, "build", "radiance_home")
    const env = { ...process.env, RADIANCE_HOME: radHome }
    const rc = await new Promise<number>((resolve) => {
      const child = spawn(convertBin, [m.path, "-o", out], { stdio: "inherit", env })
      child.on("close", (code) => resolve(code ?? 1))
      child.on("error", () => resolve(1))
    })
    if (rc === 0 && existsSync(out)) {
      console.log(`  ${verdant(glyphs.pass)} ${base}.rad`)
      converted++
    } else {
      console.log(`  ${crimson(glyphs.error)} conversion failed for ${m.path}`)
    }
  }
  return converted > 0 || chosen.length === 0 ? { ok: true } : { ok: false, note: "all conversions failed" }
}

/* ---------- chapter: tune ---------- */

async function chapterTune(ctx: WizardRun): Promise<ChapterResult & { tunedYaml?: string }> {
  const { state, repoRoot } = ctx
  chapterHead("tune", glyphs.pin + " tune — fitting models to your hardware")
  const autotuneBin = join(repoRoot, "build", "bin", "rad-autotune")
  if (!existsSync(autotuneBin)) {
    console.log(stone("  rad-autotune not built — tuning deferred. the fleet runs defaults."))
    return { ok: true, skipped: true }
  }
  const libDir = join(homedir(), ".local", "share", "empyrean", "library")
  const rads = scanForModels([libDir], undefined, 2).filter((m) => m.form === "rad")
  if (!rads.length) {
    console.log(stone("  no .rad containers to tune — skipping."))
    return { ok: true, skipped: true }
  }
  const vram = state.facts.vramGiB ?? 16
  console.log(stone(`  tuning against ${vram} GiB VRAM — rad-autotune reads the hardware itself`))
  const yamlParts: string[] = []
  for (const m of rads.slice(0, 6)) {
    const spin = spinner({ message: `tuning ${m.path.split("/").pop()}` })
    const tmp = join(homedir(), ".config", "empyrean", `tune-${m.path.split("/").pop()?.replace(/\.rad$/, "")}.yaml`)
    mkdirSync(dirname(tmp), { recursive: true })
    tryExec(autotuneBin, [m.path, "--emit-yaml", tmp], 40000)
    let out: string | null = null
    try { out = readFileSync(tmp, "utf8") } catch { /* not written */ }
    if (out && out.includes("model")) {
      yamlParts.push(out)
      spin.stop(`tuned ${m.path.split("/").pop()}`)
    } else {
      spin.stop(`no tune emitted for ${m.path.split("/").pop()} — defaults will do`)
    }
  }
  return { ok: true, tunedYaml: yamlParts.join("\n") }
}

/* ---------- chapter: fleet ---------- */

async function chapterFleet(ctx: WizardRun, tunedYaml: string | undefined): Promise<ChapterResult> {
  const { state } = ctx
  chapterHead("fleet", glyphs.active + " fleet — the server configuration")
  const fleetDir = join(homedir(), ".config", "empyrean")
  mkdirSync(fleetDir, { recursive: true })
  const fleetPath = join(fleetDir, "fleet.yaml")
  if (existsSync(fleetPath)) {
    console.log(`  ${verdant(glyphs.pass)}  fleet.yaml already exists — the wizard never overwrites operator config`)
    console.log(stone(`     ${fleetPath}`))
    return { ok: true }
  }
  /* an existing deployment keeps its fleet.yaml in the engine repo's deploy dir — that IS
   * the fleet config, and writing a competing xdg stub would only confuse. adopt, don't duplicate. */
  const deployFleet = join(state.facts.enginePath?.split("/build/")[0] ?? "__none__", "deploy")
  if (existsSync(deployFleet)) {
    try {
      const candidates = readdirSync(deployFleet)
        .filter((d) => existsSync(join(deployFleet, d, "fleet.yaml")))
      if (candidates.length) {
        console.log(`  ${verdant(glyphs.pass)}  fleet.yaml already lives in the deployment: ${stone(join(deployFleet, candidates[0], "fleet.yaml"))}`)
        console.log(stone("     adopted as-is — the wizard never duplicates operator config"))
        return { ok: true }
      }
    } catch { /* fall through to fresh write */ }
  }
  const header = [
    "# fleet.yaml — written by empyrean init. text-surgery rule: edit by hand or with the",
    "# TUI; never round-trip through a yaml library (comments and string typing are load-bearing).",
    "",
    "mesh-port: 8099",
    "",
  ].join("\n")
  writeFileSync(fleetPath, header + (tunedYaml ?? "# tuned model entries appear here after the tune chapter runs\n"), { mode: 0o644 })
  console.log(`  ${verdant(glyphs.pass)}  fleet.yaml written: ${stone(fleetPath)}`)
  return { ok: true }
}

/* ---------- chapter: harnesses ---------- */

async function chapterHarnesses(ctx: WizardRun): Promise<ChapterResult> {
  const { state, yes } = ctx
  chapterHead("harnesses", glyphs.pin + " harnesses — wiring your agents to the fleet")
  const harnesses = probeHarnesses().filter((h) => h.detected && h.configPath)
  if (!harnesses.length) {
    console.log(stone("  no configurable harnesses detected. anything OpenAI-compatible can use:"))
    console.log(endpointCard({ baseUrl: "http://127.0.0.1:8098/v1", model: state.facts.fleetModel ?? "<your-model>" }))
    return { ok: true, skipped: true }
  }
  const picks = yes
    ? harnesses.map((h) => h.id)
    : await multiselect({
        message: "wire which harnesses to the fleet?",
        items: harnesses.map((h) => ({ value: h.id, label: `${h.name} (${h.configPath})` })),
      })
  const model = state.facts.fleetModel ?? "qwen3.8-27b-iq3r-s-v4"
  const ep: FleetEndpoint = { baseUrl: "http://127.0.0.1:8098/v1", model }
  for (const id of picks as string[]) {
    const h = harnesses.find((x) => x.id === id)
    if (!h || !h.configPath) continue
    const writer = harnessWriters[id]
    if (!writer) {
      console.log(stone(`  no writer for ${h.name} yet — endpoint card:`))
      console.log(endpointCard(ep))
      continue
    }
    const existing = existsSync(h.configPath) ? readFileSync(h.configPath, "utf8") : null
    const merged = writer(existing, ep)
    if (existing) {
      copyFileSync(h.configPath, `${h.configPath}.pre-empyrean-bak`)
    }
    mkdirSync(dirname(h.configPath), { recursive: true })
    writeFileSync(h.configPath, merged)
    console.log(`  ${verdant(glyphs.pass)} ${h.name} wired ${stone(`(backup at ${h.configPath}.pre-empyrean-bak)`)}`)
  }
  return { ok: true }
}

function meshBinary(): string {
  /* the mesh ships with the operator surface itself — resolve against the wizard's
   * own tree rather than reverse-engineering a sibling checkout's name, which broke
   * the moment the monorepo stopped calling either directory by its scattered-era name. */
  const ownTree = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "radcore", "target", "release", "empyrean-mesh")
  return existsSync(ownTree) ? ownTree : "empyrean-mesh"
}

/* ---------- chapter: identity ---------- */

async function chapterIdentity(ctx: WizardRun): Promise<ChapterResult> {
  const { repoRoot } = ctx
  chapterHead("identity", aegis(glyphs.pin) + " identity — the mesh cryptographic self")
  const meshBin = meshBinary()
  const meshHome = join(homedir(), ".config", "empyrean", "mesh")
  const identityPath = join(meshHome, "vallum-identity.json")
  if (existsSync(identityPath)) {
    const spin = spinner({ message: "reading existing identity" })
    const fp = tryExec(existsSync(meshBin) ? meshBin : "empyrean-mesh", ["tunnel", "pin-fingerprints"], 8000)
    spin.stop("identity present")
    const selfLine = fp?.split("\n").find((l) => l.startsWith("self"))
    const fpShort = selfLine?.split(/\s+/)[1]?.slice(0, 8)
    console.log(`  ${aegis(glyphs.pin)}  identity: ${aegis(fpShort ? fpShort + "…" : "present")} ${stone("— never regenerate; pins are continuity")}`)
    return { ok: true }
  }
  if (!existsSync(meshBin)) {
    console.log(stone("  empyrean-mesh not built yet — identity mints on first tunnel use."))
    console.log(stone("  build with: cargo build --release --manifest-path radcore/Cargo.toml"))
    return { ok: true, skipped: true }
  }
  const spin = spinner({ message: "minting vallum identity" })
  const fp = tryExec(meshBin, ["tunnel", "pin-fingerprints"], 10000)
  spin.stop("identity minted")
  const selfLine = fp?.split("\n").find((l) => l.startsWith("self"))
  const fpShort = selfLine?.split(/\s+/)[1]?.slice(0, 8)
  console.log(`  ${aegis(glyphs.pin)}  your pinprint: ${aegis(bold(fpShort ? fpShort + "…" : "unknown"))}`)
  console.log(stone("  this is the machine's cryptographic self. it lives at ~/.config/empyrean/mesh/"))
  console.log(stone("  back it up — regenerating means re-pairing every mesh peer."))
  return { ok: true }
}

/* ---------- chapter: mesh — pairing a second machine ----------
 * optional by design: standalone is a complete empyrean install. the chapter exists
 * because pairing unaided is a multi-kilobyte hex paste with no validation and no
 * forgiveness — exactly the kind of step a wizard is for. */

async function chapterMesh(ctx: WizardRun): Promise<ChapterResult> {
  const { repoRoot, yes } = ctx
  chapterHead("mesh", aegis(glyphs.connecting) + " mesh — a second machine reaches this fleet")
  const meshBin = meshBinary()
  const st = meshState()
  if (st.peerCount > 0 && st.serveUnitExists) {
    console.log(`  ${verdant(glyphs.pass)} already meshed — ${st.peerCount} authorized peer(s), service present`)
    return { ok: true }
  }
  if (!st.hasIdentity) {
    console.log(stone("  no identity yet — the identity chapter must run first."))
    return { ok: true, skipped: true }
  }
  if (yes) {
    console.log(stone("  pairing is inherently interactive — skipped in --yes mode."))
    console.log(stone("  run ") + ember("empyrean-tui mesh") + stone(" later to pair a second machine."))
    return { ok: true, skipped: true }
  }
  console.log(stone("  a mesh lets your other machines use this fleet through a post-quantum tunnel."))
  console.log(stone("  standalone is a complete install — mesh is for the second machine, whenever it comes."))
  console.log()
  const role = await select({
    message: "what is this machine?",
    items: [
      { value: "standalone", label: "standalone — no mesh for now (empyrean-tui mesh reopens this later)" },
      { value: "host", label: "host — this machine serves the fleet; others connect to it" },
      { value: "join", label: "join — this machine borrows a fleet hosted elsewhere" },
    ],
  })
  if (role === "host") return meshHostFlow(meshBin, st)
  if (role === "join") return meshJoinFlow(meshBin)
  console.log(stone("  standalone it is — ") + ember("empyrean-tui mesh") + stone(" reopens this when a second machine arrives."))
  return { ok: true, skipped: true }
}

/* unit installation was two near-identical copies in the host and join paths — the kind
 * of duplication that drifts: one copy would get a fix the other missed. one function,
 * and the flows pass only what differs. */
async function installMeshUnit(unitContent: string, onLive: () => void): Promise<void> {
  const unitDir = join(homedir(), ".config", "systemd", "user")
  mkdirSync(unitDir, { recursive: true })
  writeFileSync(join(unitDir, "empyrean-mesh.service"), unitContent)
  const spin = spinner({ message: "enabling empyrean-mesh.service" })
  const enable = tryExec("systemctl", ["--user", "enable", "--now", "empyrean-mesh.service"], 10000)
  const active = tryExec("systemctl", ["--user", "is-active", "empyrean-mesh.service"], 5000)
  if (active?.trim() === "active") {
    spin.stop("mesh service live")
    onLive()
  } else {
    spin.stop("service did not come up")
    console.log(stone(`  systemctl said: ${(enable ?? "unknown").split("\n")[0]} — check: journalctl --user -u empyrean-mesh`))
  }
}

const vallumLineValidate = (v: string): string | null => {
  if (!v.trim()) return null
  const parsed = parseVallumLine(v)
  if (!parsed) return "empty"
  return parsed.valid ? null : (parsed.problem ?? "not a valid vallum1 line")
}

async function meshHostFlow(meshBin: string, st: ReturnType<typeof meshState>): Promise<ChapterResult> {
  /* the public line is kilobytes of hex — nobody types it; the invite file is the
   * transport, the pinprint is the human-verifiable receipt. */
  const invitePath = join(st.meshHome, "invite.txt")
  writeFileSync(invitePath, st.publicLine + "\n", { mode: 0o600 })
  console.log()
  console.log(`  ${aegis(glyphs.pin)} your invite line lives at ${bold(invitePath)}`)
  console.log(stone("  copy that file to each machine that should join — scp, usb, however."))
  console.log(stone("  it is a PUBLIC key line: sharing it is safe; it only lets peers prove they are talking to you."))
  console.log()
  let authorized = 0
  for (;;) {
    const paste = await text({
      message: authorized ? "paste another peer's vallum1 line (empty to finish)" : "paste a peer's vallum1 line (empty if the peer is not ready yet)",
      validate: vallumLineValidate,
    })
    if (paste === null || !paste.trim()) break
    const rc = await runLive(meshBin, ["tunnel", "allow", paste.trim()])
    if (rc === 0) {
      authorized++
      console.log(`  ${verdant(glyphs.pass)} peer authorized`)
    } else {
      console.log(`  ${crimson(glyphs.error)} tunnel allow failed — the peer line may be malformed`)
    }
  }
  if (!authorized) {
    console.log(stone("  no peers authorized yet — the unit installs now; authorize later with:"))
    console.log(stone("  empyrean-mesh tunnel allow <peer-line>"))
  }
  await installMeshUnit(renderServeUnit(meshBin, "0.0.0.0:9443", "127.0.0.1:8099"), () => {
    console.log(`  ${verdant(glyphs.pass)} serving the fleet on 0.0.0.0:9443 — peers reach it by presence discovery`)
  })
  return { ok: true }
}

async function meshJoinFlow(meshBin: string): Promise<ChapterResult> {
  /* the endpoint is only a seed — presence beacons take over discovery once the tunnel
   * exists (VRL1), so a dhcp lease change on the host does not break the pairing. */
  const endpoint = await text({
    message: "host endpoint (ip:port — usually port 9443)",
    validate: (v) => (isValidEndpoint(v) ? null : "shape: 192.168.x.x:9443"),
  })
  if (endpoint === null) return { ok: true, skipped: true }
  const hostLine = await text({
    message: "paste the host's vallum1 line (from its invite.txt)",
    validate: vallumLineValidate,
  })
  if (hostLine === null) return { ok: true, skipped: true }
  const allowRc = await runLive(meshBin, ["tunnel", "allow", hostLine.trim()])
  if (allowRc !== 0) {
    return { ok: false, note: "tunnel allow rejected the host line" }
  }
  console.log(`  ${verdant(glyphs.pass)} host authorized`)
  await installMeshUnit(renderConnectUnit(meshBin, endpoint.trim(), hostLine.trim(), "127.0.0.1:8098"), () => {
    console.log()
    console.log(stone("  the tunnel listens on 127.0.0.1:8098 — the fleet of the host, in your loopback."))
    console.log(stone("  presence keys provision themselves through the first connection; within seconds"))
    console.log(stone("  endpoint discovery takes over and the seed ip stops mattering."))
    console.log(`  ${aegis(glyphs.pin)} verify with: empyrean-mesh tunnel pin-fingerprints`)
  })
  return { ok: true }
}

/* standalone pairing entry — `empyrean-tui mesh`. pairing is not init-state business:
 * a machine paired today and unpaired tomorrow should not confuse --resume bookkeeping,
 * so the standalone path skips state entirely and just runs the flow. */
export async function runMeshStandalone(repoRoot: string): Promise<number> {
  banner()
  const result = await chapterMesh({ state: { version: 1, completed: {}, facts: {} }, repoRoot, yes: false })
  console.log()
  return result.ok ? 0 : 1
}

/* ---------- chapter: ceremony ---------- */

/* one small boundary owned here instead of two curl subprocesses: the wizard speaks HTTP
 * to its own fleet, and node has fetch. json bodies are json bodies — not serialized text
 * threaded through argv. failures answer undefined: the ceremony degrades to guidance. */
async function postChatOnce(endpoint: string, model: string, timeoutMs: number): Promise<string | undefined> {
  try {
    const res = await fetch(`${endpoint}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model,
        messages: [{ role: "user", content: "In one short sentence, announce that you are alive and running locally." }],
        max_tokens: 60,
      }),
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!res.ok) return undefined
    const body = await res.json() as { choices?: { message?: { content?: string } }[] }
    return body.choices?.[0]?.message?.content?.trim() || undefined
  } catch {
    return undefined
  }
}

async function chapterCeremony(ctx: WizardRun): Promise<ChapterResult> {
  const { state } = ctx
  chapterHead("ceremony", glyphs.active + " first inference")
  const endpoint = "http://127.0.0.1:8098"
  const spin = spinner({ message: "checking whether the fleet answers" })
  let fleetUp = false
  try {
    const res = await fetch(`${endpoint}/health`, { signal: AbortSignal.timeout(5000) })
    fleetUp = res.ok
  } catch { /* unreachable reads exactly like unhealthy here — either way, not answering */ }
  if (!fleetUp) {
    spin.stop("fleet not answering yet")
    console.log()
    console.log(stone("  start it when ready — ") + ember("empyrean-tui start") + stone(" — then the moment this was all for:"))
    console.log(stone("  ask it anything. those are your GPU's words, in your house, under your keys."))
    console.log()
    console.log(stone("  empyrean is built for the hardware they ignored."))
    return { ok: true }
  }
  spin.stop("fleet is live")
  const ask = spinner({ message: "first inference — your gpu is thinking" })
  const words = await postChatOnce(endpoint, state.facts.fleetModel ?? "default", 60000)
  ask.stop("answered")
  console.log()
  flame("first words")
  console.log()
  if (words) {
    console.log(`  ${ember(words)}`)
  } else {
    console.log(stone("  (no reply this time — the fleet may still be warming. ask it yourself:)"))
  }
  console.log()
  flame()
  console.log()
  console.log(stone("  those are your GPU's words, in your house, under your keys."))
  console.log(`  ${ember(bold("empyrean is built for the hardware they ignored."))}`)
  console.log()
  await leaderboardMoment(ctx, state.facts.fleetModel ?? "")
  return { ok: true }
}

/* the leaderboard moment: measure what this machine actually does, compare it
 * against the community board, and — when it wins or fills a gap — offer to
 * contribute. everything degrades silently: this is a bonus, never a blocker.
 * upload is ALWAYS intentional — yes-mode notes and moves on, exactly like
 * conversion: no network act of publication happens on a default. */
async function leaderboardMoment(ctx: WizardRun, fleetModel: string): Promise<void> {
  const { state, yes } = ctx
  const endpoint = "http://127.0.0.1:8098"
  /* yes-mode never picks a model — measure the fleet default and let the response
   * name what actually served. the board keys on canonical identity, never alias. */
  const model = fleetModel.replace(/\.rad$/, "") || "default"
  const spin = spinner({ message: "measuring what your gpu actually does — fixed prompt, greedy, four runs" })
  const measured = await measureDecodeSeries({ endpoint, model })
  if (!measured) {
    spin.stop("measurement inconclusive — the board moment passes")
    return
  }
  spin.stop(`measured ${medianOf(measured.samples).toFixed(1)} tok/s median over ${measured.samples.length} runs`)
  /* a degenerate model at speed is a broken conversion, not a record. say so in
   * words and never offer the board — speed means nothing when output collapsed. */
  if (measured.degenerate) {
    console.log(crimson("  the output collapsed into repetition — this configuration decodes garbage at speed."))
    console.log(stone("  that is a conversion or quantization problem, not a record. nothing reaches the board."))
    return
  }
  const arch = probeGfxArch()
  if (!arch) {
    console.log(stone("  gpu arch unknown (no rocminfo) — the board comparison cannot key this machine"))
    return
  }
  const canonical = measured.servedModel
  const reports = await fetchBoard()
  const board = bestPerKey(reports)
  const verdict = surpassCheck(board, { arch, model: canonical, decodeMedian: medianOf(measured.samples) })
  if (verdict.kind === "surpass") {
    console.log()
    console.log(`  ${ember(glyphs.active)} ${bold("this beats the community best")} — ${verdict.measured.toFixed(1)} vs ${verdict.standing.toFixed(1)} tok/s on ${arch} (+${verdict.deltaPct.toFixed(0)}%)`)
  } else if (verdict.kind === "new-key") {
    console.log()
    console.log(`  ${ember(glyphs.active)} ${bold("no measurement exists for this arch × model")} — yours would be the first`)
  } else {
    console.log(stone(`  the community best for this arch × model stands at ${verdict.kind === "below" ? verdict.standing.toFixed(1) : "?"} tok/s — yours is in good company`))
    return
  }
  const lbState = loadLeaderboardState()
  if (!shouldPrompt(lbState, verdict)) {
    console.log(stone("  (contribution already offered for this key — not asking twice)"))
    return
  }
  saveLeaderboardState(recordPrompted(lbState, verdict))
  if (yes) {
    console.log(stone("  --yes mode: noted, not uploaded. contribution is always an intentional act."))
    return
  }
  const contribute = await confirm({
    message: "contribute this measurement to the public leaderboard? (review the exact json first)",
    defaultValue: true,
  })
  if (contribute !== true) {
    console.log(stone("  kept local. the board is there when you want it."))
    return
  }
  /* the serving truth, not a guess: the fleet entry the wizard's own tuning wrote.
   * the kv dtype is part of what a config MEANS — a wrong one corrupts the board. */
  const serving = parseFleetYamlModels(PATHS.fleetYaml).find((e) => (e.id ?? "").replace(/\.rad$/, "") === canonical || basename(e.radPath ?? "") === `${canonical}.rad`)
  const handle = resolveHandle()
  const { report, privacyProblems } = buildSubmission({
    arch,
    model: canonical,
    gpuModel: state.facts.gpuModel ?? "AMD GPU",
    vramTotalGiB: state.facts.vramGiB ?? undefined,
    ctx: serving?.ctx ?? 65536,
    kvDtype: (serving?.kv ?? "i4r") as never,
    decode: measured.samples,
    handle,
    harnessLabel: "empyrean-tui wizard ceremony — fixed-prompt greedy series",
    correctnessDetail: `degeneration screen clean over ${measured.screenedRuns} visible completion(s) — word/char dominance test, fixed-prompt greedy`,
  })
  if (privacyProblems.length) {
    console.log(crimson(`  privacy scan refused the submission: ${privacyProblems[0]} — report the bug, this should never happen`))
    return
  }
  console.log()
  console.log(stone("  exactly this json, nothing else:"))
  console.log(stone(JSON.stringify(report, null, 2).split("\n").slice(0, 30).join("\n")))
  console.log()
  const action = await select({
    message: "how to contribute it",
    items: [
      { value: "issue", label: "open a github issue with this report (uses gh cli)" },
      { value: "save", label: "save the file locally — contribute it yourself later" },
      { value: "skip", label: "actually, not now" },
    ],
  })
  if (action === "issue") {
    const ok = submitViaGhIssue(report)
    console.log(ok
      ? ember("  issue opened — a maintainer transcribes it into the board. thank you.")
      : stone("  gh cli failed — the file is still saveable; re-run or save manually."))
  } else if (action === "save") {
    const dir = join(homedir(), ".config", "empyrean", "leaderboard")
    mkdirSync(dir, { recursive: true })
    const file = join(dir, `${report.id}.json`)
    writeFileSync(file, JSON.stringify(report, null, 2) + "\n")
    console.log(ember(`  saved ${file}`))
    console.log(stone("  contribute it at github.com/KidIkaros/empyrean-leaderboard when ready"))
  } else {
    console.log(stone("  kept local."))
  }
}

function medianOf(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b)
  const n = s.length
  return n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2
}

function leaderboardStatePath(): string {
  return join(homedir(), ".config", "empyrean", "leaderboard-state.json")
}

function loadLeaderboardState(): LeaderboardState {
  try {
    const parsed = JSON.parse(readFileSync(leaderboardStatePath(), "utf8")) as LeaderboardState
    if (Array.isArray(parsed.promptedKeys)) return parsed
  } catch { /* absent or corrupt is an empty state — never a wizard failure */ }
  return { promptedKeys: [] }
}

function saveLeaderboardState(state: LeaderboardState): void {
  try {
    writeFileSync(leaderboardStatePath(), JSON.stringify(state, null, 2) + "\n", { mode: 0o600 })
  } catch { /* state persistence is best-effort — the prompt cadence degrades to ask-again */ }
}

function resolveHandle(): string {
  try {
    const out = tryExec("gh", ["api", "user", "--jq", ".login"], 8000)
    const login = out?.trim()
    if (login && /^[a-zA-Z0-9-]+$/.test(login)) return login
  } catch { /* fall through */ }
  return "anonymous"
}

function submitViaGhIssue(report: unknown): boolean {
  const title = `report: ${(report as { key: { gpu_arch: string; model: string } }).key.gpu_arch} × ${(report as { key: { model: string } }).key.model}`
  const bodyFile = join(homedir(), ".config", "empyrean", "leaderboard", `issue-${(report as { id: string }).id}.md`)
  try {
    mkdirSync(dirname(bodyFile), { recursive: true })
    writeFileSync(bodyFile, `measurement report — please transcribe into reports/\n\n\`\`\`json\n${JSON.stringify(report, null, 2)}\n\`\`\`\n`)
    const out = tryExec("gh", ["issue", "create", "--repo", "KidIkaros/empyrean-leaderboard", "--title", title, "--body-file", bodyFile], 20000)
    return Boolean(out && out.includes("github.com"))
  } catch {
    return false
  }
}

/* ---------- the orchestrator ---------- */

export async function runWizard(opts: { resume?: boolean; yes?: boolean; repoRoot: string; statePath?: string }): Promise<number> {
  banner()
  const state = loadState(opts.statePath)
  const todo = opts.resume ? remainingChapters(state) : CHAPTER_ORDER
  if (!todo.length) {
    console.log(verdant("  init already complete — every chapter verified done."))
    console.log(stone("  to re-run from scratch: rm ~/.config/empyrean/init-state.json"))
    return 0
  }
  const persist = () => saveState(state, opts.statePath)
  const ctx: WizardRun = { state, repoRoot: opts.repoRoot, yes: opts.yes ?? false }
  let chosen: DiscoveredModel[] = []
  let tunedYaml: string | undefined

  const run = async (id: ChapterId): Promise<boolean> => {
    let result: ChapterResult
    switch (id) {
      case "preflight": result = await chapterPreflight(ctx); break
      case "engine": result = await chapterEngine(ctx); break
      case "models": {
        const r = await chapterModels(ctx)
        result = r; chosen = r.chosen ?? []
        break
      }
      case "convert": result = await chapterConvert(chosen, ctx); break
      case "tune": {
        const r = await chapterTune(ctx)
        result = r; tunedYaml = r.tunedYaml
        break
      }
      case "fleet": result = await chapterFleet(ctx, tunedYaml); break
      case "harnesses": result = await chapterHarnesses(ctx); break
      case "identity": result = await chapterIdentity(ctx); break
      case "mesh": result = await chapterMesh(ctx); break
      case "ceremony": result = await chapterCeremony(ctx); break
      default: result = { ok: true }
    }
    if (result.ok) {
      markComplete(state, id)
      persist()
      return true
    }
    if (!result.skipped) {
      console.log()
      console.log(crimson(`  chapter ${id} could not complete${result.note ? ` — ${result.note}` : ""}.`))
      console.log(stone("  fix the cause and re-run: empyrean-tui init --resume"))
      return false
    }
    markComplete(state, id)
    persist()
    return true
  }

  for (const id of todo) {
    const proceeded = await run(id)
    if (!proceeded) return 1
  }
  console.log()
  flame("init complete")
  console.log()
  return 0
}
