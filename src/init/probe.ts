/* Wizard probes — pure detection primitives. Everything here is read-only and side-effect free:
 * the wizard's chapters decide what to do with the facts, the probes only gather them.
 * Each probe degrades to null/false rather than throwing — a missing fact is information,
 * not an exception. */

import { execFileSync } from "node:child_process"
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

export interface GpuFact {
  present: boolean
  vendor: string
  model: string
  vramGiB: number | null
  driver: string | null
  rocmVisible: boolean
}

export function tryExec(cmd: string, args: string[], timeout = 6000): string | null {
  try {
    return execFileSync(cmd, args, { timeout, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })
  } catch {
    return null
  }
}

/* AMD GPU detection: sysfs carries both the device model and the VRAM sizing.
 * lspci gives the marketing name; /sys/bus/pci/devices/.../mem_info_vram_total the bytes. */
export function probeGpu(sysfsRoot = "/sys/bus/pci/devices"): GpuFact {
  const none: GpuFact = { present: false, vendor: "", model: "", vramGiB: null, driver: null, rocmVisible: false }
  try {
    const devices = readdirSync(sysfsRoot)
    for (const dev of devices) {
      const base = join(sysfsRoot, dev)
      try {
        const vendor = readFileSync(join(base, "vendor"), "utf8").trim()
        if (vendor !== "0x1002") continue // AMD or nothing — empyrean's entire premise
        /* one card shows up as several PCI functions — bridges, audio, the GPU itself.
         * only the real GPU carries mem_info_vram_total; functions without it are not
         * the device we report, so keep scanning rather than returning a half-empty fact. */
        const vramPath = join(base, "mem_info_vram_total")
        if (!existsSync(vramPath)) continue
        const bytes = parseInt(readFileSync(vramPath, "utf8").trim(), 10)
        const vramGiB = Number.isFinite(bytes) && bytes > 0 ? Math.round((bytes / 1024 ** 3) * 10) / 10 : null
        let driver: string | null = null
        try {
          driver = existsSync(join(base, "driver")) ? "amdgpu" : null
        } catch { /* no driver bound */ }
        /* the pci.ids database lags new silicon (gfx1200 read as plain "Device" at launch),
         * so prefer rocm-smi's card series name when ROCm is installed and fall back
         * through lspci — a generic "AMD GPU" with correct VRAM still drives tuning. */
        const rocmSmi = tryExec("rocm-smi", ["--showproductname"], 5000)
        const rocmMatch = rocmSmi?.match(/Card series:\s*(.+)/i) || rocmSmi?.match(/Card Series\s+(.+)/i)
        const lspci = tryExec("lspci", ["-s", dev.replace(/^[0-9a-fA-F]{4}:/, "")])
        const lspciMatch = lspci?.match(/(Radeon[^(,\n]+|RX\s?\d{4}\s?\w*)/i)
        const model = rocmMatch?.[1]?.trim() || (lspciMatch ? lspciMatch[0].trim() : "AMD GPU")
        return { present: true, vendor: "amd", model, vramGiB, driver, rocmVisible: existsSync("/dev/kfd") }
      } catch {
        continue
      }
    }
    return none
  } catch {
    return none
  }
}

export interface ToolchainFact {
  git: boolean
  cmake: boolean
  cargo: boolean
  node: boolean
  python3: boolean
  rocm: boolean
  cc: boolean
}

export function probeToolchain(): ToolchainFact {
  const has = (cmd: string, args = ["--version"]) => tryExec(cmd, args, 4000) !== null
  return {
    git: has("git"),
    cmake: has("cmake"),
    cargo: has("cargo"),
    node: has("node"),
    python3: has("python3"),
    rocm: existsSync("/opt/rocm") || has("hipcc"),
    cc: has("cc", ["--version"]) || has("gcc", ["--version"]) || has("clang"),
  }
}

export function probeDiskGiB(path: string): number | null {
  try {
    const out = tryExec("df", ["-BG", "--output=avail", path], 3000)
    const m = out?.match(/(\d+)G/)
    return m ? parseInt(m[1], 10) : null
  } catch {
    return null
  }
}

/* Harness detection — agent harnesses already on the machine that the wizard can wire
 * to the fleet. Detection is evidence-based: config dirs and binaries, not guesses. */
export interface HarnessFact {
  id: string
  name: string
  detected: boolean
  evidence: string[]
  /** config file the wizard would write or merge */
  configPath: string | null
}

export function probeHarnesses(home = homedir()): HarnessFact[] {
  const evidence = (paths: string[]) => paths.filter((p) => existsSync(p.replace(/^~/, home)))
  const facts: HarnessFact[] = [
    {
      id: "hermes",
      name: "Hermes Agent",
      detected: false,
      evidence: evidence(["~/.hermes/config.yaml", "~/.local/bin/hermes"]),
      configPath: join(home, ".hermes", "config.yaml"),
    },
    {
      id: "opencode",
      name: "OpenCode",
      detected: false,
      evidence: evidence(["~/.config/opencode", "~/.opencode/bin/opencode"]),
      configPath: join(home, ".config", "opencode", "opencode.json"),
    },
    {
      id: "aider",
      name: "Aider",
      detected: false,
      evidence: evidence(["~/.aider.conf.yml", "~/.local/bin/aider"]),
      configPath: join(home, ".aider.conf.yml"),
    },
    {
      id: "lmstudio",
      name: "LM Studio",
      detected: false,
      evidence: evidence(["~/.lmstudio", "~/.cache/lm-studio"]),
      configPath: null, // lmstudio is a model SOURCE for scanning, not a fleet client
    },
    {
      id: "ollama",
      name: "Ollama",
      detected: false,
      evidence: evidence(["~/.ollama"]),
      configPath: null, // likewise a model source
    },
  ]
  for (const f of facts) f.detected = f.evidence.length > 0
  return facts
}

/* Model discovery — scan the usual habitats for inference weights in every form empyrean
 * can use: ready .rad containers, convertible safetensors checkpoints, convertible GGUFs.
 * Direct inspection only; never follows symlinks outside the roots, never recurses deep. */
export type ModelForm = "rad" | "safetensors" | "gguf"
export interface DiscoveredModel {
  path: string
  form: ModelForm
  sizeBytes: number
  /** crude parameter-count read from the filename when present, e.g. "27b" → 27 */
  sizeHintB: number | null
  convertible: boolean
}

const DEFAULT_MODEL_ROOTS = [
  "~/.cache/huggingface",
  "~/.lmstudio",
  "~/.ollama",
  "~/.local/share/empyrean",
  "~/models",
  "~/Models",
]

export function sizeHintFromName(name: string): number | null {
  const m = name.toLowerCase().match(/(\d+(?:\.\d+)?)\s*b(?:\b|[-_.])/) || name.toLowerCase().match(/[-_x](\d+(?:\.\d+)?)b[-_.]/)
  return m ? parseFloat(m[1]) : null
}

function walkModels(dir: string, depth: number, maxDepth: number, out: DiscoveredModel[]): void {
  if (depth > maxDepth) return
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const ent of entries) {
    if (ent.name.startsWith(".")) continue
    const full = join(dir, ent.name)
    /* huggingface caches store weights as hash-named blobs and expose them through
     * snapshot SYMLINKS — a Dirent test reads the link itself and rejects exactly the
     * entries that matter. statSync follows, so resolve every entry once and branch
     * on what it resolves to. */
    let resolved: ReturnType<typeof statSync> | null = null
    try {
      resolved = statSync(full)
    } catch {
      continue
    }
    if (resolved.isDirectory()) {
      // a directory holding safetensors IS a checkpoint
      walkModels(full, depth + 1, maxDepth, out)
    } else if (resolved.isFile()) {
      const low = ent.name.toLowerCase()
      try {
        const size = statSync(full).size
        if (low.endsWith(".rad")) {
          out.push({ path: full, form: "rad", sizeBytes: size, sizeHintB: sizeHintFromName(ent.name), convertible: false })
        } else if (low.endsWith(".gguf") && size > 100 * 1024 * 1024) {
          /* conversion-truth (measured 2026-12-18): architecture plugins mostly claim only
           * UNQUANTISED input — an already-quantised gguf converts only where the arch
           * ships an ftype-specific plugin, which is the exception. the wizard surfaces
           * these as maybe-convertible and lets the converter itself give the verdict. */
          out.push({ path: full, form: "gguf", sizeBytes: size, sizeHintB: sizeHintFromName(ent.name), convertible: true })
        } else if (low.endsWith(".safetensors") && size > 100 * 1024 * 1024) {
          // part of a sharded checkpoint — record the directory once, not every shard
          const asCheckpoint = { path: dir, form: "safetensors" as const, sizeBytes: size, sizeHintB: sizeHintFromName(dir), convertible: true }
          if (!out.some((o) => o.form === "safetensors" && o.path === dir)) out.push(asCheckpoint)
        }
      } catch {
        continue
      }
    }
  }
}

/* removable-media libraries are a real pattern in this community — multi-terabyte model
 * collections live on usb drives under /mnt and /media. they get one shallow level of
 * scanning: deep walks on spinning rust are a bad welcome gift, and well-kept libraries
 * are shallow anyway. */
const MEDIA_ROOTS = ["/mnt", "/media"]

export function scanForModels(extraRoots: string[] = [], home = homedir(), maxDepth = 4): DiscoveredModel[] {
  const roots = [...DEFAULT_MODEL_ROOTS, ...extraRoots].map((r) => r.replace(/^~/, home))
  const out: DiscoveredModel[] = []
  for (const root of roots) {
    if (!existsSync(root)) continue
    walkModels(root, 0, maxDepth, out)
  }
  for (const media of MEDIA_ROOTS) {
    if (!existsSync(media)) continue
    try {
      for (const mount of readdirSync(media)) {
        walkModels(join(media, mount), 0, 2, out) // shallow only — see MEDIA_ROOTS
      }
    } catch { /* unreadable mount table — nothing lost */ }
  }
  // dedupe by path
  const seen = new Set<string>()
  return out.filter((m) => (seen.has(m.path) ? false : (seen.add(m.path), true)))
}
