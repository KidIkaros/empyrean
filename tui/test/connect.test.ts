import { strict as assert } from "node:assert"
import { createServer } from "node:http"
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import {
  chooseConnectModel,
  normalizeEndpointUrl,
  runConnectCommand,
  stripStaleContextCache,
  wireLocalAuxCompression,
} from "../src/connect.ts"

test("normalizeEndpointUrl normalizes bare host:port, root URL, and /v1 URL", () => {
  assert.deepEqual(normalizeEndpointUrl("192.168.1.200:8098"), {
    rootUrl: "http://192.168.1.200:8098",
    apiBaseUrl: "http://192.168.1.200:8098/v1",
    hostPort: "192.168.1.200:8098",
  })
  assert.deepEqual(normalizeEndpointUrl("http://domain.local:8098/v1/"), {
    rootUrl: "http://domain.local:8098",
    apiBaseUrl: "http://domain.local:8098/v1",
    hostPort: "domain.local:8098",
  })
})

test("stripStaleContextCache removes matching endpoint entries and preserves others", () => {
  const input = [
    "context_lengths:",
    "  google/gemini-3-flash@https://openrouter.ai/v1:",
    "    1048576",
    "  qwen4-35b-a3b-disciplined-i4r@http://127.0.0.1:8098/v1: 65536",
    "  qwen3.8-27b-iq3r-s-v4@http://127.0.0.1:8098/v1:",
    "    65536",
    "  other@http://192.168.1.50:1234/v1: 32768",
    "",
  ].join("\n")
  const { updated, removed } = stripStaleContextCache(input, "http://127.0.0.1:8098/v1")
  assert.equal(removed, 2)
  assert.ok(updated.includes("google/gemini-3-flash"))
  assert.ok(updated.includes("other@http://192.168.1.50:1234/v1"))
  assert.ok(!updated.includes("127.0.0.1:8098"))
})

test("wireLocalAuxCompression updates auxiliary.compression while preserving comments", () => {
  const input = [
    "# top comment",
    "model:",
    "  default: qwen-a",
    "auxiliary:",
    "  vision:",
    "    provider: auto",
    "  compression:",
    "    provider: auto",
    "    model: google/gemini-3-flash-preview",
    "    base_url: ''",
    "    timeout: 120",
    "",
  ].join("\n")
  const out = wireLocalAuxCompression(input, "http://domain.local:8098", "qwen-a")
  assert.ok(out.includes("# top comment"))
  assert.ok(out.includes("    provider: empyrean"))
  assert.ok(out.includes("    model: qwen-a"))
  assert.ok(out.includes("    base_url: http://domain.local:8098/v1"))
  assert.ok(out.includes("    timeout: 120"))
  assert.ok(out.includes("  vision:\n    provider: auto"))
})

test("chooseConnectModel picks the first canonical id and never invents a role alias", () => {
  assert.equal(chooseConnectModel(["qwen-a", "gemma-b"], ""), "qwen-a")
  assert.equal(chooseConnectModel(["qwen-a", "gemma-b"], "gemma-b"), "gemma-b")
  assert.equal(chooseConnectModel([], ""), "")
})

async function captureConsole<T>(fn: () => Promise<T>): Promise<{ out: string; err: string; result: T }> {
  const origLog = console.log
  const origErr = console.error
  let out = ""
  let err = ""
  console.log = (...args: unknown[]) => { out += args.join(" ") + "\n" }
  console.error = (...args: unknown[]) => { err += args.join(" ") + "\n" }
  try {
    const result = await fn()
    return { out, err, result }
  } finally {
    console.log = origLog
    console.error = origErr
  }
}

async function withStubModels(models: Array<{ id: string }>, fn: (port: number) => Promise<void>): Promise<void> {
  const server = createServer((req, res) => {
    if (req.method === "GET" && req.url === "/v1/models") {
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ data: models }))
      return
    }
    res.writeHead(404).end("{}")
  })
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r))
  const addr = server.address()
  if (!addr || typeof addr === "string") throw new Error("no bind")
  try {
    await fn(addr.port)
  } finally {
    await new Promise<void>((r) => server.close(() => r()))
  }
}

async function withTempHome<T>(fn: (home: string) => Promise<T>): Promise<T> {
  const home = mkdtempSync(join(tmpdir(), "radtui-connect-"))
  const oldHome = process.env.HOME
  process.env.HOME = home
  try {
    return await fn(home)
  } finally {
    if (oldHome === undefined) delete process.env.HOME
    else process.env.HOME = oldHome
    rmSync(home, { recursive: true, force: true })
  }
}

test("runConnectCommand writes Hermes with the first canonical id and canonical aux model", async () => {
  await withTempHome(async (home) => {
    await withStubModels([{ id: "qwen-a" }, { id: "gemma-b" }], async (port) => {
      const { result } = await captureConsole(() =>
        runConnectCommand([`http://127.0.0.1:${port}`, "--local-aux"]),
      )
      assert.equal(result, 0)
      const cfg = readFileSync(join(home, ".hermes", "config.yaml"), "utf8")
      assert.ok(cfg.includes('default: "qwen-a"'), cfg)
      assert.ok(cfg.includes("model: qwen-a"), cfg)
      assert.ok(cfg.includes(`base_url: http://127.0.0.1:${port}/v1`), cfg)
      assert.ok(!cfg.includes("active"), cfg)
      assert.ok(!cfg.includes("fast"), cfg)
    })
  })
})

test("runConnectCommand refuses an endpoint with no advertised models and writes nothing", async () => {
  await withTempHome(async (home) => {
    await withStubModels([], async (port) => {
      const { err, result } = await captureConsole(() =>
        runConnectCommand([`http://127.0.0.1:${port}`]),
      )
      assert.equal(result, 1)
      assert.ok(err.includes("No models are advertised"), err)
      assert.equal(existsSync(join(home, ".hermes", "config.yaml")), false)
    })
  })
})
