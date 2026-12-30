import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { mergeHermesConfig } from "./init/harnesses.ts"

export interface NormalizedEndpoint {
  rootUrl: string
  apiBaseUrl: string
  hostPort: string
}

export function normalizeEndpointUrl(raw: string): NormalizedEndpoint {
  let s = raw.trim().replace(/\/+$/, "")
  if (!/^https?:\/\//i.test(s)) s = `http://${s}`
  s = s.replace(/\/v1$/i, "")
  const u = new URL(s)
  const rootUrl = `${u.protocol}//${u.host}`
  return {
    rootUrl,
    apiBaseUrl: `${rootUrl}/v1`,
    hostPort: u.host,
  }
}

/* Removes stale context_lengths cache entries matching the endpoint's host:port (or baseUrl). */
export function stripStaleContextCache(
  yamlText: string,
  baseUrl: string,
): { updated: string; removed: number } {
  const norm = normalizeEndpointUrl(baseUrl)
  const lines = yamlText.split("\n")
  const out: string[] = []
  let removed = 0
  let skipContinuation = false

  for (const line of lines) {
    if (skipContinuation) {
      if (line.startsWith("    ")) continue
      skipContinuation = false
    }
    if (line.startsWith("  ") && !line.startsWith("    ")) {
      const matchesUrl =
        line.includes(`@${norm.apiBaseUrl}`) ||
        line.includes(`@${norm.rootUrl}`) ||
        line.includes(`@${norm.hostPort}`) ||
        line.includes(`//${norm.hostPort}`)
      if (matchesUrl) {
        removed += 1
        skipContinuation = true
        continue
      }
    }
    out.push(line)
  }

  return { updated: out.join("\n"), removed }
}

/* Line-aware text surgery to repoint auxiliary.compression at local Empyrean without PyYAML. */
export function wireLocalAuxCompression(
  yamlText: string,
  baseUrl: string,
  auxModel: string,
): string {
  const norm = normalizeEndpointUrl(baseUrl)
  const lines = yamlText.split("\n")
  let inAux = false
  let inComp = false
  let compIdx = -1
  const seen = new Set<string>()

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!
    if (raw.length > 0 && raw[0] !== " " && raw[0] !== "\t" && raw[0] !== "#") {
      const head = raw.split("#", 1)[0]!.trim()
      inAux = head === "auxiliary:"
      inComp = false
      continue
    }
    if (!inAux) continue
    if (raw.startsWith("  ") && !raw.startsWith("    ")) {
      const head = raw.split("#", 1)[0]!.trim()
      inComp = head === "compression:"
      if (inComp) compIdx = i
      continue
    }
    if (!inComp) continue
    if (raw.startsWith("    ") && !raw.startsWith("      ")) {
      const trimmed = raw.trim()
      const colon = trimmed.indexOf(":")
      if (colon < 0) continue
      const key = trimmed.slice(0, colon)
      if (key === "provider") {
        lines[i] = "    provider: empyrean"
        seen.add(key)
      } else if (key === "model") {
        lines[i] = `    model: ${auxModel}`
        seen.add(key)
      } else if (key === "base_url") {
        lines[i] = `    base_url: ${norm.apiBaseUrl}`
        seen.add(key)
      }
    }
  }

  if (compIdx >= 0) {
    const insert: string[] = []
    if (!seen.has("provider")) insert.push("    provider: empyrean")
    if (!seen.has("model")) insert.push(`    model: ${auxModel}`)
    if (!seen.has("base_url")) insert.push(`    base_url: ${norm.apiBaseUrl}`)
    if (insert.length) lines.splice(compIdx + 1, 0, ...insert)
    return lines.join("\n")
  }

  const block = [
    "auxiliary:",
    "  compression:",
    "    provider: empyrean",
    `    model: ${auxModel}`,
    `    base_url: ${norm.apiBaseUrl}`,
  ]
  const trimmedEnd = yamlText.endsWith("\n") ? yamlText : `${yamlText}\n`
  return `${trimmedEnd}\n${block.join("\n")}\n`
}

interface ModelListItem {
  id?: string
  max_model_len?: number
  context_length?: number
}

/* Canonical model choice: an explicit request wins, else the first advertised model.
 * Never invents a role alias such as `active` — a fresh fleet has none. */
export function chooseConnectModel(ids: string[], requested: string): string {
  const wanted = requested.trim()
  if (wanted) return wanted
  return ids.find((id) => id.trim().length > 0) ?? ""
}

export async function runConnectCommand(args: string[]): Promise<number> {
  let rawUrl = ""
  let requestedModel = ""
  let localAux = false
  let dryRun = false

  for (let i = 0; i < args.length; i++) {
    const a = args[i]!
    if (a === "--model" && args[i + 1]) {
      requestedModel = args[++i]!
    } else if (a.startsWith("--model=")) {
      requestedModel = a.slice("--model=".length)
    } else if (a === "--local-aux") {
      localAux = true
    } else if (a === "--dry-run") {
      dryRun = true
    } else if (a === "-h" || a === "--help") {
      console.log(
        "Usage: empyrean connect <url> [--model ID] [--local-aux] [--dry-run]\n" +
          "Examples:\n" +
          "  empyrean connect http://domain.local:8098\n" +
          "  empyrean connect http://192.168.1.200:8098 --local-aux\n" +
          "  empyrean connect http://127.0.0.1:8098 --dry-run",
      )
      return 0
    } else if (!a.startsWith("-") && !rawUrl) {
      rawUrl = a
    }
  }

  if (!rawUrl) {
    console.error("Usage: empyrean connect <url> [--model ID] [--local-aux] [--dry-run]")
    return 1
  }

  let ep: NormalizedEndpoint
  try {
    ep = normalizeEndpointUrl(rawUrl)
  } catch (err) {
    console.error(`Invalid URL '${rawUrl}': ${err instanceof Error ? err.message : String(err)}`)
    return 1
  }

  console.log(`Probing ${ep.apiBaseUrl}/models ...`)
  let items: ModelListItem[] = []
  try {
    const res = await fetch(`${ep.apiBaseUrl}/models`, { signal: AbortSignal.timeout(8000) })
    if (!res.ok) {
      console.error(`Endpoint returned HTTP ${res.status} ${res.statusText}`)
      return 1
    }
    const body = (await res.json()) as { data?: ModelListItem[] }
    items = Array.isArray(body.data) ? body.data : []
  } catch (err) {
    console.error(`Failed to reach ${ep.apiBaseUrl}/models: ${err instanceof Error ? err.message : String(err)}`)
    return 1
  }

  console.log(`  Discovered ${items.length} model(s):`)
  for (const m of items) {
    const ctx = m.max_model_len ?? m.context_length ?? "default"
    console.log(`    - ${m.id ?? "(unnamed)"} (ctx=${ctx})`)
  }

  const ids = items.map((m) => m.id).filter((x): x is string => Boolean(x))
  const chosenModel = chooseConnectModel(ids, requestedModel)
  if (!chosenModel) {
    console.error("No models are advertised by this endpoint — add a model or pass --model ID.")
    return 1
  }
  const auxModel = chosenModel

  const targets = [join(homedir(), ".hermes")]
  const omhDir = join(homedir(), ".hermes", "profiles", "omh-tui")
  if (existsSync(omhDir)) targets.push(omhDir)

  for (const dir of targets) {
    const cfgPath = join(dir, "config.yaml")
    const existing = existsSync(cfgPath) ? readFileSync(cfgPath, "utf8") : null
    let merged = mergeHermesConfig(existing, {
      baseUrl: ep.apiBaseUrl,
      model: chosenModel,
      displayName: "Empyrean Fleet",
    })
    if (localAux) {
      merged = wireLocalAuxCompression(merged, ep.apiBaseUrl, auxModel)
    }

    if (dryRun) {
      console.log(`  [dry-run] would update ${cfgPath} -> ${ep.apiBaseUrl} (model=${chosenModel}${localAux ? `, aux=${auxModel}` : ""})`)
    } else {
      mkdirSync(dirname(cfgPath), { recursive: true })
      writeFileSync(cfgPath, merged, "utf8")
      console.log(`  Updated ${cfgPath} -> ${ep.apiBaseUrl} (model=${chosenModel})`)
    }

    const cachePath = join(dir, "context_length_cache.yaml")
    if (existsSync(cachePath)) {
      const cacheRaw = readFileSync(cachePath, "utf8")
      const { updated, removed } = stripStaleContextCache(cacheRaw, ep.apiBaseUrl)
      if (removed > 0) {
        if (dryRun) {
          console.log(`  [dry-run] would clear ${removed} stale entry/entries from ${cachePath}`)
        } else {
          writeFileSync(cachePath, updated, "utf8")
          console.log(`  Cleared ${removed} stale entry/entries from ${cachePath}`)
        }
      }
    }
  }

  console.log("")
  console.log(`OpenAI Base URL   : ${ep.apiBaseUrl}`)
  console.log(`Anthropic Base URL: ${ep.rootUrl}`)
  console.log(`Default Model     : ${chosenModel}`)
  if (!requestedModel && ids[0]) console.log(`  (wired to first listed model; pass --model ID to pick another)`)
  return 0
}
