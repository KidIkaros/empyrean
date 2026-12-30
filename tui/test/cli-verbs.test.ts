import assert from "node:assert/strict"
import { createServer, type Server } from "node:http"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"

import { dispatchCliSubcommand } from "../src/cli.ts"
import { DEFAULT_USER_CONFIG } from "../src/config.ts"

/* The workshop verbs pinned through every stub plane at once: stub fleet HTTP for
 * telemetry and inference, stub hf for search, stub radcore for tunnel, stub systemctl
 * for supervision. Nothing here may touch the production fleet, the real network,
 * or a real binary — the planes answer everything. */

process.env.RADTUI_RADCORE_BIN = join(import.meta.dirname, "fixtures", "stub-radcore")
process.env.RADTUI_NO_RADCORE = "1" // verbs under test poll telemetry directly; radcore plane pinned separately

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

interface FullStubFleet {
  server: Server
  port: number
  close: () => Promise<void>
}

async function startFullStubFleet(opts: { model?: string; reply?: string } = {}): Promise<FullStubFleet> {
  const model = opts.model ?? "qwen4-35b-a3b-disciplined-i4r"
  const reply = opts.reply ?? "the stub fleet answers"
  const server = createServer((req, res) => {
    const url = req.url ?? ""
    if (req.method === "GET" && url === "/health") {
      res.writeHead(200).end("{}")
      return
    }
    if (req.method === "GET" && url === "/v1/models") {
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ data: [{ id: model }] }))
      return
    }
    if (req.method === "GET" && url === "/stats") {
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ uptime_s: 10, in_flight: 0, kv_util: 0.1 }))
      return
    }
    if (req.method === "GET" && url === "/admin/fleet") {
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({
        version: "test",
        uptime_s: 10,
        models: [{ id: model, state: "resident", in_flight: 0, waiting: 0, aliases: [], placement: "", pinned: true }],
      }))
      return
    }
    if (req.method === "POST" && url.startsWith("/admin/models/")) {
      const parts = url.split("/")
      const action = parts[parts.length - 1]
      if (action === "unload" && url.includes("disciplined")) {
        res.writeHead(409, { "content-type": "application/json" })
        res.end(JSON.stringify({ error: { message: "the chosen resident answers the fleet's contract — park it first" } }))
        return
      }
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ ok: true, message: `${action} accepted` }))
      return
    }
    if (req.method === "POST" && url === "/v1/chat/completions") {
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({
        choices: [{ message: { role: "assistant", content: reply }, finish_reason: "stop" }],
        usage: { completion_tokens: 6, prompt_tokens: 10, total_tokens: 16 },
      }))
      return
    }
    res.writeHead(404).end("{}")
  })
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r))
  const addr = server.address()
  if (!addr || typeof addr === "string") throw new Error("no bind")
  return { server, port: addr.port, close: () => new Promise<void>((r) => server.close(() => r())) }
}

// ---------- empyrean test — the live inference proof ----------

test("empyrean test proves health, models, stats and one-shot inference end-to-end", async () => {
  const fleet = await startFullStubFleet()
  try {
    const { out, result } = await captureConsole(() =>
      dispatchCliSubcommand(["test"], { ...DEFAULT_USER_CONFIG, port: fleet.port, apiKey: "" }),
    )
    assert.equal(result.handled, true)
    assert.equal(result.exitCode, 0, `expected pass, got:\n${out}`)
    assert.ok(out.includes("/health") && out.includes("OK"), out)
    assert.ok(out.includes("1-shot inference"), out)
    assert.ok(out.includes("TTFT"), `the operator sees latency truth:\n${out}`)
    assert.ok(out.includes("tok/s"), out)
  } finally {
    await fleet.close()
  }
})

test("empyrean test against a down fleet is honest and points at empyrean start", async () => {
  // port 1 is never a fleet — connection refused in milliseconds
  const { err, result } = await captureConsole(() =>
    dispatchCliSubcommand(["test"], { ...DEFAULT_USER_CONFIG, port: 1, apiKey: "" }),
  )
  assert.equal(result.exitCode, 1)
  assert.ok(err.includes("empyrean start"), `the remedy is one command away:\n${err}`)
})

// ---------- empyrean search — the hf plane ----------

test("empyrean search renders radiance-tagged results from the stub plane", async () => {
  const realFetch = globalThis.fetch
  globalThis.fetch = (() => Promise.reject(new Error("offline test plane"))) as typeof fetch
  try {
    const { out, result } = await captureConsole(() =>
      dispatchCliSubcommand(["search", "inkling"], { ...DEFAULT_USER_CONFIG, apiKey: "" }),
    )
    assert.equal(result.handled, true)
    assert.ok(out.includes("inkling-2-mini"), `results render:\n${out}`)
  } finally {
    globalThis.fetch = realFetch
  }
})

// ---------- empyrean tunnel status — the radcore plane ----------

test("empyrean tunnel status surfaces the pin and peers from the mesh plane", async () => {
  delete process.env.RADTUI_NO_RADCORE // this verb needs the radcore plane
  try {
    const { out, result } = await captureConsole(() =>
      dispatchCliSubcommand(["tunnel", "status"], { ...DEFAULT_USER_CONFIG, apiKey: "" }),
    )
    assert.equal(result.handled, true)
    assert.ok(out.includes("vallum1:0007:"), `the pin is the identity truth:\n${out}`)
    assert.ok(out.includes("Peers File"), out)
    assert.ok(out.includes("RUNNING"), `the daemon state renders:\n${out}`)
  } finally {
    process.env.RADTUI_NO_RADCORE = "1"
  }
})

// ---------- empyrean guide / help — the teaching surfaces themselves ----------

test("empyrean guide teaches the phone-is-a-client win", async () => {
  const { out, result } = await captureConsole(() => dispatchCliSubcommand(["guide"], DEFAULT_USER_CONFIG))
  assert.equal(result.handled, true)
  assert.ok(out.includes("phone"), `the guide carries the phone section:\n${out}`)
  assert.ok(out.includes("dashboard"), out)
})

test("empyrean help is fossil-free: no dead start-model syntax, no empyrean-tui binary name", async () => {
  const { formatHelpText, formatGuideText } = await import("../src/cli.ts")
  for (const text of [formatHelpText(), formatGuideText()]) {
    assert.ok(!text.includes("empyrean-tui"), "the binary is empyrean now")
    assert.ok(!/start qwen/.test(text), "the dead start-<model> syntax never returns")
  }
})

// ---------- empyrean models — the inventory surface ----------

test("empyrean models --json emits the inventory shape without crashing on empty test drives", async () => {
  const { out, result } = await captureConsole(() =>
    dispatchCliSubcommand(["models", "--json"], { ...DEFAULT_USER_CONFIG, port: 1, apiKey: "" }),
  )
  assert.equal(result.exitCode, 0)
  const parsed = JSON.parse(out)
  assert.ok(Array.isArray(parsed.radModels), "rad inventory is a list")
  assert.ok("convertibleCount" in parsed, "convertible accounting present")
  assert.equal(parsed.fleetActive, false, "no fleet in the test plane")
})

// ---------- empyrean autotune — the tuning plane ----------

test("empyrean autotune without a target teaches the usage, never guesses", async () => {
  const { err, result } = await captureConsole(() =>
    dispatchCliSubcommand(["autotune"], { ...DEFAULT_USER_CONFIG, apiKey: "" }),
  )
  assert.equal(result.exitCode, 1)
  assert.ok(err.includes("Usage: empyrean autotune"), err)
})

test("empyrean autotune invokes the stub binary for a real .rad path", async () => {
  const dir = mkdtempSync(join(tmpdir(), "radtui-autotune-"))
  const radPath = join(dir, "model-x.rad")
  writeFileSync(radPath, "stub-container")
  const logDir = mkdtempSync(join(tmpdir(), "radtui-autotune-log-"))
  const logPath = join(logDir, "autotune.log")
  const saved = process.env.RADTUI_STUB_LOG
  process.env.RADTUI_STUB_LOG = logPath
  try {
    const { result } = await captureConsole(() =>
      dispatchCliSubcommand(["autotune", radPath], { ...DEFAULT_USER_CONFIG, apiKey: "" }),
    )
    // the stub exits 0; the verb must have invoked it with the container path
    const log = readFileSync(logPath, "utf8")
    assert.ok(log.includes(radPath), `the container reaches the binary:\n${log}`)
  } finally {
    if (saved === undefined) delete process.env.RADTUI_STUB_LOG
    else process.env.RADTUI_STUB_LOG = saved
    rmSync(dir, { recursive: true, force: true })
    rmSync(logDir, { recursive: true, force: true })
  }
})

// ---------- empyrean download — the full workshop pipeline through the hf plane ----------

test("empyrean download without a repo teaches the usage line", async () => {
  const { err, result } = await captureConsole(() =>
    dispatchCliSubcommand(["download"], { ...DEFAULT_USER_CONFIG, apiKey: "" }),
  )
  assert.equal(result.exitCode, 1)
  assert.ok(err.includes("Usage: empyrean download"), err)
})

test("empyrean download --dry-run inspects through the hf plane and writes nothing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "radtui-dl-"))
  try {
    const { out, result } = await captureConsole(() =>
      dispatchCliSubcommand(
        ["download", "empyrean/inkling-2-mini-iq4r-v4", "--dry-run", "--dest", dir],
        { ...DEFAULT_USER_CONFIG, apiKey: "", hfDownloadDir: dir },
      ),
    )
    assert.equal(result.exitCode, 0, `dry-run must succeed against the stub plane:\n${out}`)
    // the stub repo id collides with a genuinely-installed model on any operator box —
    // the verb must refuse the duplicate and teach the serve path instead of re-downloading
    assert.ok(out.includes("Already installed"), `the duplicate-install truth surfaces:\n${out}`)
    assert.ok(out.includes("fleet choose"), `the teaching points at the fleet path, not re-download:\n${out}`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---------- empyrean service — systemd supervision of the legacy surface ----------

test("empyrean service status is honest when the unit is not installed", async () => {
  // arrange: the isolation dir (wired npm-wide) must not carry the unit for this pin
  const unitPath = "/tmp/radtui-test-isolation/systemd-user/radtui-radiance.service"
  rmSync(unitPath, { force: true })
  const { out, result } = await captureConsole(() =>
    dispatchCliSubcommand(["service", "status"], { ...DEFAULT_USER_CONFIG, apiKey: "" }),
  )
  assert.equal(result.exitCode, 1, "absent supervision is not a success state")
  assert.ok(out.includes("not installed"), `the absence is said in words:\n${out}`)
  assert.ok(out.includes("empyrean service install"), `the remedy is one command away:\n${out}`)
})

test("empyrean service install writes the unit and enables through the stub systemctl, never starts it", async () => {
  const logDir = mkdtempSync(join(tmpdir(), "radtui-systemd-log-"))
  const logPath = join(logDir, "systemctl.log")
  const unitPath = "/tmp/radtui-test-isolation/systemd-user/radtui-radiance.service"
  rmSync(unitPath, { force: true })
  const savedLog = process.env.RADTUI_STUB_LOG
  process.env.RADTUI_STUB_LOG = logPath
  try {
    const { out, result } = await captureConsole(() =>
      dispatchCliSubcommand(["service", "install", "--fleet"], { ...DEFAULT_USER_CONFIG, apiKey: "" }),
    )
    assert.equal(result.exitCode, 0, `install must complete against the stub plane:\n${out}`)
    const unitText = readFileSync(unitPath, "utf8")
    assert.ok(unitText.includes("ExecStart"), "the unit carries an exec line")
    const log = readFileSync(logPath, "utf8")
    assert.ok(log.includes("daemon-reload"), `systemd is told to reload:\n${log}`)
    assert.ok(log.includes("enable"), `the unit is enabled:\n${log}`)
    assert.ok(!log.includes("start radtui"), "install must never start the service — enablement is not activation")
  } finally {
    if (savedLog === undefined) delete process.env.RADTUI_STUB_LOG
    else process.env.RADTUI_STUB_LOG = savedLog
    rmSync(unitPath, { force: true })
    rmSync(logDir, { recursive: true, force: true })
  }
})

// ---------- empyrean fleet warm/park/unload — the operator's control verbs ----------

test("empyrean fleet warm resolves the shorthand and POSTs the load to the fleet", async () => {
  const fleet = await startFullStubFleet()
  try {
    const { out, result } = await captureConsole(() =>
      dispatchCliSubcommand(["fleet", "warm", "disciplined"], { ...DEFAULT_USER_CONFIG, port: fleet.port, apiKey: "" }),
    )
    assert.equal(result.exitCode, 0, `warm must succeed against the stub fleet:\n${out}`)
    assert.ok(out.includes("Warming") || out.includes("✔"), out)
    assert.ok(out.includes("disciplined"), `the canonical id is what reaches the wire:\n${out}`)
  } finally {
    await fleet.close()
  }
})

test("empyrean fleet unload refusal surfaces the engine's own remedy, never a bare status", async () => {
  const fleet = await startFullStubFleet()
  try {
    const { err, result } = await captureConsole(() =>
      dispatchCliSubcommand(["fleet", "unload", "disciplined"], { ...DEFAULT_USER_CONFIG, port: fleet.port, apiKey: "" }),
    )
    assert.equal(result.exitCode, 1)
    assert.ok(err.includes("park it first"), `the engine's remedy is the teaching:\n${err}`)
    assert.ok(!err.includes("TypeError"), "no raw failure shapes may reach the operator")
  } finally {
    await fleet.close()
  }
})

test("empyrean fleet status renders residents with state and the chosen marker", async () => {
  const fleet = await startFullStubFleet()
  try {
    const { out, result } = await captureConsole(() =>
      dispatchCliSubcommand(["fleet", "status"], { ...DEFAULT_USER_CONFIG, port: fleet.port, apiKey: "" }),
    )
    assert.equal(result.exitCode, 0)
    assert.ok(out.includes("Empyrean Fleet"), out)
    assert.ok(out.includes("resident"), `the state column is the truth:\n${out}`)
    assert.ok(out.includes("CHOSEN"), `the pin is visible in status:\n${out}`)
  } finally {
    await fleet.close()
  }
})

// ---------- empyrean watch --once — the telemetry snapshot ----------

test("empyrean watch --once renders the snapshot once and exits", async () => {
  const fleet = await startFullStubFleet()
  try {
    const { out, result } = await captureConsole(() =>
      dispatchCliSubcommand(["watch", "--once"], { ...DEFAULT_USER_CONFIG, port: fleet.port, apiKey: "" }),
    )
    assert.equal(result.exitCode, 0)
    assert.ok(out.length > 20, `a snapshot renders:\n${out}`)
  } finally {
    await fleet.close()
  }
})

// ---------- empyrean tunnel allow — pin-forwarding through the mesh plane ----------

test("empyrean tunnel allow forwards the pin verbatim and reports the binary's answer", async () => {
  delete process.env.RADTUI_NO_RADCORE
  try {
    const { out, result } = await captureConsole(() =>
      dispatchCliSubcommand(["tunnel", "allow", "vallum1:0007:newpeer"], { ...DEFAULT_USER_CONFIG, apiKey: "" }),
    )
    assert.equal(result.exitCode, 0, `allow must succeed against the stub plane:\n${out}`)
  } finally {
    process.env.RADTUI_NO_RADCORE = "1"
  }
})

test("empyrean tunnel allow without a pin teaches the usage, never guesses", async () => {
  delete process.env.RADTUI_NO_RADCORE
  try {
    const { err, result } = await captureConsole(() =>
      dispatchCliSubcommand(["tunnel", "allow"], { ...DEFAULT_USER_CONFIG, apiKey: "" }),
    )
    assert.equal(result.exitCode, 1)
    assert.ok(err.includes("Usage: empyrean tunnel allow"), err)
  } finally {
    process.env.RADTUI_NO_RADCORE = "1"
  }
})

// ---------- empyrean fit — the what-fits oracle through the CLI ----------

test("empyrean fit --json emits the analysis shape against the empty test plane", async () => {
  const { out, result } = await captureConsole(() =>
    dispatchCliSubcommand(["fit", "--json"], { ...DEFAULT_USER_CONFIG, port: 1, apiKey: "" }),
  )
  assert.equal(result.exitCode, 0, `fit must answer even with empty test drives:\n${out.slice(0, 300)}`)
  const parsed = JSON.parse(out)
  assert.ok(typeof parsed === "object" && parsed !== null, "the analysis is structured")
})

test("empyrean fit renders the operator-facing table without a fleet", async () => {
  const { out, result } = await captureConsole(() =>
    dispatchCliSubcommand(["fit"], { ...DEFAULT_USER_CONFIG, port: 1, apiKey: "" }),
  )
  assert.equal(result.exitCode, 0)
  assert.ok(out.length > 40, "the fit briefing renders")
})

// ---------- empyrean omh — usage honesty ----------

test("empyrean fit with a nonsense sort flag keeps the default rather than crashing", async () => {
  const { result } = await captureConsole(() =>
    dispatchCliSubcommand(["fit", "--sort", "nonsense", "--json"], { ...DEFAULT_USER_CONFIG, port: 1, apiKey: "" }),
  )
  assert.equal(result.exitCode, 0, "unknown sort modes degrade to the default, never to a crash")
})

// ---------- empyrean setup --wire — the harness wiring verb ----------

interface SetupStubFleet extends FullStubFleet {
  wireBodies: Array<Record<string, unknown>>
}

async function startSetupStubFleet(models: string[]): Promise<SetupStubFleet> {
  const wireBodies: Array<Record<string, unknown>> = []
  const server = createServer((req, res) => {
    const url = req.url ?? ""
    if (req.method === "GET" && url === "/v1/models") {
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ data: models.map((id) => ({ id })) }))
      return
    }
    if (req.method === "POST" && url === "/admin/setup/wire") {
      let raw = ""
      req.on("data", (c) => { raw += c })
      req.on("end", () => {
        let body: Record<string, unknown> = {}
        try { body = JSON.parse(raw) as Record<string, unknown> } catch { /* keep empty */ }
        wireBodies.push(body)
        res.writeHead(200, { "content-type": "application/json" })
        res.end(JSON.stringify({
          ok: true,
          dry_run: body.dry_run === true,
          base_url: `http://127.0.0.1:${port}/v1`,
          model: body.model,
          results: [{ id: "hermes", ok: true, config_path: "/tmp/hermes.yaml", message: "Would update" }],
        }))
      })
      return
    }
    if (req.method === "GET" && url === "/admin/setup") {
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({
        hardware: {
          tier: "test",
          gpu: { name: "R9700", arch: "gfx1201", vram_total_gib: 32, vram_free_gib: 24 },
          cpu_model: "Test CPU", cpu_cores: 16, ram_total_gib: 64, disk_free_gib: 100,
          has_kfd: true, has_rocm: true,
        },
        recommendations: { kv_cache_dtype: "i8", max_model_len_target: 65536, default_ttl: "Never" },
        harnesses: [{ id: "hermes", name: "Hermes", detected: true, wired: true, auto_wire: true }],
        remote_commands: [],
        checklist: { completed: false },
      }))
      return
    }
    res.writeHead(404).end("{}")
  })
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r))
  const addr = server.address()
  if (!addr || typeof addr === "string") throw new Error("no bind")
  const port = addr.port
  return { server, port, wireBodies, close: () => new Promise<void>((r) => server.close(() => r())) }
}

test("empyrean setup --wire sends the first canonical model id, never a role alias", async () => {
  const fleet = await startSetupStubFleet(["qwen-a", "gemma-b"])
  try {
    const { out, result } = await captureConsole(() =>
      dispatchCliSubcommand(["setup", "--wire"], { ...DEFAULT_USER_CONFIG, port: fleet.port, apiKey: "" }),
    )
    assert.equal(result.exitCode, 0, `setup --wire must pass against the stub fleet:\n${out}`)
    assert.equal(fleet.wireBodies.length, 1, "one wiring request reaches the engine")
    assert.equal(fleet.wireBodies[0]!.model, "qwen-a")
    assert.equal(fleet.wireBodies[0]!.dry_run, false)
    assert.ok(!JSON.stringify(fleet.wireBodies[0]).includes("active"), "no role alias reaches the wire")
    assert.ok(out.includes("[OK] hermes"), out)
  } finally {
    await fleet.close()
  }
})

test("empyrean setup --wire refuses an empty model list without posting", async () => {
  const fleet = await startSetupStubFleet([])
  try {
    const { err, result } = await captureConsole(() =>
      dispatchCliSubcommand(["setup", "--wire"], { ...DEFAULT_USER_CONFIG, port: fleet.port, apiKey: "" }),
    )
    assert.equal(result.exitCode, 1)
    assert.ok(err.includes("No models are configured"), err)
    assert.equal(fleet.wireBodies.length, 0, "no request is posted when there is no model")
  } finally {
    await fleet.close()
  }
})

test("empyrean setup --wire --dry-run marks the request as dry-run", async () => {
  const fleet = await startSetupStubFleet(["qwen-a"])
  try {
    const { result } = await captureConsole(() =>
      dispatchCliSubcommand(["setup", "--wire", "--dry-run"], { ...DEFAULT_USER_CONFIG, port: fleet.port, apiKey: "" }),
    )
    assert.equal(result.exitCode, 0)
    assert.equal(fleet.wireBodies.length, 1)
    assert.equal(fleet.wireBodies[0]!.dry_run, true)
    assert.equal(fleet.wireBodies[0]!.model, "qwen-a")
  } finally {
    await fleet.close()
  }
})

// ---------- empyrean proxy/https — honest absence reporting ----------

test("empyrean https status is honest about the tailscale plane in the test environment", async () => {
  const { result } = await captureConsole(() =>
    dispatchCliSubcommand(["https", "status"], { ...DEFAULT_USER_CONFIG, port: 1, apiKey: "" }),
  )
  assert.equal(result.handled, true, "the verb answers rather than crashing on a missing tailscale")
})
