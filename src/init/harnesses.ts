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
  const name = ep.displayName ?? "Empyrean mesh fleet"
  if (!existing) {
    return [
      "model:",
      `  default: "${ep.model}"`,
      '  provider: "empyrean"',
      `  base_url: "${ep.baseUrl}"`,
      "",
      "providers:",
      "  empyrean:",
      `    api: ${ep.baseUrl}`,
      `    name: ${name}`,
      `    default_model: ${ep.model}`,
      "",
    ].join("\n")
  }
  let src = existing
  const lines = src.split("\n")
  // ensure the empyrean providers entry exists
  if (!/^\s+empyrean:\s*$/m.test(src)) {
    const providersIdx = lines.findIndex((l) => /^providers:\s*$/.test(l))
    const entry = ["  empyrean:", `    api: ${ep.baseUrl}`, `    name: ${name}`, `    default_model: ${ep.model}`]
    if (providersIdx >= 0) {
      lines.splice(providersIdx + 1, 0, ...entry)
    } else {
      lines.push("", "providers:", ...entry)
    }
    src = lines.join("\n")
  }
  // repoint the top-level model: section — the two keys we own, line-anchored
  const repoint = (key: string, value: string): void => {
    const re = new RegExp(`^(  ${key}: ).*$`, "m")
    if (re.test(src)) {
      src = src.replace(re, `$1"${value}"`)
    }
  }
  repoint("provider", "empyrean")
  repoint("base_url", ep.baseUrl)
  repoint("default", ep.model)
  return src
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
