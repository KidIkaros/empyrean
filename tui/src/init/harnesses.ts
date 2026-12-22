/* Harness integration — pure config-merge logic for every agent harness the wizard can wire.
 * Each writer takes existing file content (or absence) and produces the merged result.
 * Pure functions: file IO lives in the wizard chapters, so tests exercise everything here.
 *
 * YAML rule applies project-wide: never round-trip a commented yaml through a library.
 * Hermes and aider configs are commented yaml — edits are line-aware text surgery.
 * opencode is json — structural merge is safe there. */

export interface FleetEndpoint {
  baseUrl: string // e.g. http://127.0.0.1:8098/v1
  model: string // the fleet model id to offer as default
  displayName?: string
}

/* ---------- hermes ---------- */
/* The keyless entry: a named providers: entry + model section pointing at the empyrean
 * provider. Mirrors exactly what the manual setup proved out — keyless resolution requires
 * the named entry, the provider plugin is a separate user-level install step. */
export function mergeHermesConfig(existing: string | null, ep: FleetEndpoint): string {
  const name = ep.displayName ?? "Empyrean Fleet"
  const block = [
    "  empyrean:",
    `    name: ${name}`,
    `    base_url: ${ep.baseUrl}`,
    "    api_key: empyrean-keyless",
    `    default_model: ${ep.model}`,
    "    models_discovered: true",
  ]
  if (!existing) {
    return [
      "model:",
      `  default: "${ep.model}"`,
      "  provider: custom:empyrean",
      `  base_url: ${ep.baseUrl}`,
      "",
      "providers:",
      ...block,
      "",
    ].join("\n")
  }
  const lines = existing.split("\n")
  let section = ""
  let providersIdx = -1
  let empStart = -1
  let empEnd = -1
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!
    const s = raw.trim()
    if (!s || s.startsWith("#")) continue
    if (raw[0] !== " " && raw[0] !== "\t") {
      const head = s.split("#", 1)[0]!.trim()
      if (empStart >= 0 && empEnd < 0) empEnd = i
      section = head.endsWith(":") ? head.slice(0, -1) : ""
      if (section === "providers") providersIdx = i
      continue
    }
    if (section === "providers" && raw.startsWith("  ") && !raw.startsWith("    ")) {
      if (empStart >= 0 && empEnd < 0) empEnd = i
      const head = s.split("#", 1)[0]!.trim()
      if (head === "empyrean:") empStart = i
    }
  }
  if (empStart >= 0 && empEnd < 0) empEnd = lines.length
  if (empStart >= 0) {
    lines.splice(empStart, empEnd - empStart, ...block)
  } else if (providersIdx >= 0) {
    lines.splice(providersIdx + 1, 0, ...block)
  } else {
    lines.push("", "providers:", ...block)
  }

  let modelIdx = -1
  let inModel = false
  let seenDefault = false
  let seenProvider = false
  let seenBase = false
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!
    const s = raw.trim()
    if (!s || s.startsWith("#")) continue
    if (raw[0] !== " " && raw[0] !== "\t") {
      const head = s.split("#", 1)[0]!.trim()
      inModel = head === "model:"
      if (inModel) modelIdx = i
      continue
    }
    if (inModel && raw.startsWith("  ") && !raw.startsWith("    ")) {
      const colon = s.indexOf(":")
      if (colon < 0) continue
      const key = s.slice(0, colon).trim()
      if (key === "default") {
        lines[i] = `  default: "${ep.model}"`
        seenDefault = true
      } else if (key === "provider") {
        lines[i] = "  provider: custom:empyrean"
        seenProvider = true
      } else if (key === "base_url") {
        lines[i] = `  base_url: ${ep.baseUrl}`
        seenBase = true
      }
    }
  }
  if (modelIdx >= 0) {
    const add: string[] = []
    if (!seenDefault) add.push(`  default: "${ep.model}"`)
    if (!seenProvider) add.push("  provider: custom:empyrean")
    if (!seenBase) add.push(`  base_url: ${ep.baseUrl}`)
    if (add.length) lines.splice(modelIdx + 1, 0, ...add)
  } else {
    lines.unshift("model:", `  default: "${ep.model}"`, "  provider: custom:empyrean", `  base_url: ${ep.baseUrl}`, "")
  }
  return lines.join("\n")
}

/* ---------- opencode ---------- */
/* opencode consumes AI-SDK-style providers; a keyless OpenAI-compatible endpoint is a
 * named provider with the openai-compatible npm adapter. Pure JSON merge. */
export function mergeOpencodeConfig(existing: string | null, ep: FleetEndpoint): string {
  let doc: Record<string, unknown> = {}
  if (existing) {
    try {
      doc = JSON.parse(existing)
    } catch {
      doc = {}
    }
  }
  const providers = (doc.provider ?? {}) as Record<string, unknown>
  providers.empyrean = {
    npm: "@ai-sdk/openai-compatible",
    name: ep.displayName ?? "Empyrean",
    options: { baseURL: ep.baseUrl },
    models: {
      [ep.model]: { name: `${ep.model} (empyrean)` },
    },
  }
  doc.provider = providers
  if (!doc.model) doc.model = `empyrean/${ep.model}`
  return JSON.stringify(doc, null, 2) + "\n"
}

/* ---------- aider ---------- */
/* aider reads .aider.conf.yml — flat yaml keys. Line-aware surgery, same rule. */
export function mergeAiderConfig(existing: string | null, ep: FleetEndpoint): string {
  const openaiBase = ep.baseUrl.replace(/\/v1\/?$/, "")
  const wanted: Record<string, string> = {
    "openai-api-base": openaiBase,
    "openai-api-key": "empyrean-keyless", // aider insists on a key string; the fleet ignores it
    model: `openai/${ep.model}`,
  }
  if (!existing) {
    return Object.entries(wanted)
      .map(([k, v]) => `${k}: ${v}`)
      .join("\n") + "\n"
  }
  let src = existing
  for (const [k, v] of Object.entries(wanted)) {
    const re = new RegExp(`^${k}:.*$`, "m")
    if (re.test(src)) {
      src = src.replace(re, `${k}: ${v}`)
    } else {
      src = src.trimEnd() + `\n${k}: ${v}\n`
    }
  }
  return src
}

/* ---------- the generic answer ---------- */
/* harnesses without a writer get the endpoint card — enough to wire anything
 * OpenAI-compatible by hand. */
export function endpointCard(ep: FleetEndpoint): string {
  return [
    `  base URL : ${ep.baseUrl}`,
    `  model    : ${ep.model}`,
    `  API key  : none needed — the fleet is keyless on loopback`,
  ].join("\n")
}

export const harnessWriters: Record<string, (existing: string | null, ep: FleetEndpoint) => string> = {
  hermes: mergeHermesConfig,
  opencode: mergeOpencodeConfig,
  aider: mergeAiderConfig,
}
