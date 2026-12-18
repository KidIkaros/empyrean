import { createServer, type Server, type IncomingMessage, type ServerResponse } from "node:http"
import { test } from "node:test"
import assert from "node:assert/strict"
import { listKeys, mintKey, outcomeLine, revokeKey, rotateKey, type KeyScope } from "../src/fleetkeys.ts"

/* A stub of the fleet's /admin/keys contract, implementing the real invariants:
 * the first key is operator scope, the ring never empties, the last operator never
 * leaves, and plaintext is shown once at mint/rotate only. The behavioural mirror of
 * core/server/keyring.cpp — if these drift, the client lies to the operator. */
interface StubKey {
  name: string
  scope: KeyScope
  plaintext: string
  created: number
  last_used: number
}

function makeKeyringStub() {
  const keys = new Map<string, StubKey>()
  let counter = 0
  let keyed = false /* becomes true once the first key exists — the gate closes */

  const err = (res: ServerResponse, status: number, message: string) => {
    res.writeHead(status, { "content-type": "application/json" })
    res.end(JSON.stringify({ error: { message, type: status === 401 ? "authentication_error" : "invalid_request_error" } }))
  }
  const operatorCount = () => [...keys.values()].filter((k) => k.scope === "operator").length

  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? "/", "http://x")
    const auth = req.headers.authorization ?? ""
    const presented = auth.startsWith("Bearer ") ? auth.slice(7) : ""
    const heldKey = [...keys.values()].find((k) => k.plaintext === presented)
    const isOperator = !keyed || heldKey?.scope === "operator" /* keyless loopback counts pre-keying */

    const chunks: Buffer[] = []
    req.on("data", (c) => chunks.push(c))
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString()
      /* The gate: once keyed, every route wants a key the ring holds. */
      if (keyed && !heldKey) return err(res, 401, "invalid api key")
      /* Admin routes are operator territory. */
      if (keyed && !isOperator) return err(res, 403, "the fleet's admin routes answer the operator only")

      if (req.method === "GET" && url.pathname === "/admin/keys") {
        res.writeHead(200, { "content-type": "application/json" })
        res.end(JSON.stringify({
          object: "list",
          data: [...keys.values()].map((k) => ({ name: k.name, scope: k.scope, created: k.created, last_used: k.last_used })),
        }))
        return
      }
      if (req.method === "POST" && url.pathname === "/admin/keys") {
        const parsed = JSON.parse(body || "{}") as { name?: string; scope?: KeyScope }
        const scope = parsed.scope ?? "operator"
        if (!parsed.name) return err(res, 400, 'expected a json object {"name": ..., "scope": ...}')
        if (keys.has(parsed.name)) return err(res, 400, `a key named '${parsed.name}' already exists`)
        if (keys.size === 0 && scope !== "operator")
          return err(res, 400, "the ring's first key must be operator scope — mint the operator key first, then service keys under it")
        counter += 1
        const key: StubKey = {
          name: parsed.name,
          scope,
          plaintext: `rad-${String(counter).padStart(64, "0")}`,
          created: 1000 + counter,
          last_used: 0,
        }
        keys.set(key.name, key)
        keyed = true
        res.writeHead(200, { "content-type": "application/json" })
        res.end(JSON.stringify({ name: key.name, scope: key.scope, created: key.created, key: key.plaintext }))
        return
      }
      const rotateMatch = url.pathname.match(/^\/admin\/keys\/([^/]+)\/rotate$/)
      if (req.method === "POST" && rotateMatch) {
        const key = keys.get(decodeURIComponent(rotateMatch[1]!))
        if (!key) return err(res, 404, `no key named '${rotateMatch[1]}'`)
        counter += 1
        key.plaintext = `rad-${String(counter).padStart(64, "0")}`
        key.created = 1000 + counter
        res.writeHead(200, { "content-type": "application/json" })
        res.end(JSON.stringify({ name: key.name, scope: key.scope, created: key.created, key: key.plaintext }))
        return
      }
      const deleteMatch = url.pathname.match(/^\/admin\/keys\/([^/]+)$/)
      if (req.method === "DELETE" && deleteMatch) {
        const name = decodeURIComponent(deleteMatch[1]!)
        const key = keys.get(name)
        if (!key) return err(res, 404, `no key named '${name}'`)
        if (keys.size === 1)
          return err(res, 409, `'${name}' is the ring's last key — emptying the ring would fail the deployment open`)
        if (key.scope === "operator" && operatorCount() === 1)
          return err(res, 409, `'${name}' is the ring's last operator key — revoking it would end remote administration`)
        keys.delete(name)
        res.writeHead(200, { "content-type": "application/json" })
        res.end(JSON.stringify({ name, revoked: true }))
        return
      }
      err(res, 404, "unknown path")
    })
  })
  return server
}

async function withServer<T>(server: Server, fn: (port: number) => Promise<T>): Promise<T> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const addr = server.address()
  const port = typeof addr === "object" && addr ? addr.port : 0
  try {
    return await fn(port)
  } finally {
    server.closeAllConnections?.()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
}

test("the bootstrap flow: first mint is operator, plaintext shown once, then the gate closes", async () => {
  await withServer(makeKeyringStub(), async (port) => {
    /* keyless: service-first is refused with the invariant's remedy */
    const trap = await mintKey(port, "", "ci-runner", "service")
    assert.equal(trap.kind, "bad-request")
    if (trap.kind === "bad-request") assert.match(trap.message, /first key must be operator/)

    /* the operator key mints keyless — the loopback operator bootstrap */
    const minted = await mintKey(port, "", "operator-main", "operator")
    assert.equal(minted.kind, "ok")
    if (minted.kind !== "ok") return
    assert.match(minted.value.plaintext, /^rad-[0-9]{64}$/)
    assert.equal(minted.value.info.scope, "operator")

    /* the gate is closed now: keyless list is refused */
    const unauth = await listKeys(port, "")
    assert.equal(unauth.kind, "unauthorized")

    /* the operator key lists */
    const listed = await listKeys(port, minted.value.plaintext)
    assert.equal(listed.kind, "ok")
    if (listed.kind !== "ok") return
    assert.equal(listed.value.length, 1)
    assert.equal(listed.value[0]!.name, "operator-main")
    assert.equal((listed.value[0] as unknown as Record<string, unknown>).key, undefined)
  })
})

test("scope enforcement: the service key authenticates but cannot administer", async () => {
  await withServer(makeKeyringStub(), async (port) => {
    const op = await mintKey(port, "", "operator-main", "operator")
    assert.equal(op.kind, "ok")
    if (op.kind !== "ok") return
    const svc = await mintKey(port, op.value.plaintext, "ci-runner", "service")
    assert.equal(svc.kind, "ok")
    if (svc.kind !== "ok") return

    const svcList = await listKeys(port, svc.value.plaintext)
    assert.equal(svcList.kind, "forbidden")
    const svcMint = await mintKey(port, svc.value.plaintext, "sneaky", "operator")
    assert.equal(svcMint.kind, "forbidden")
  })
})

test("rotate swaps material and revocation follows the invariants", async () => {
  await withServer(makeKeyringStub(), async (port) => {
    const op = await mintKey(port, "", "operator-main", "operator")
    assert.equal(op.kind, "ok")
    if (op.kind !== "ok") return
    const svc = await mintKey(port, op.value.plaintext, "ci-runner", "service")
    assert.equal(svc.kind, "ok")
    if (svc.kind !== "ok") return

    const rotated = await rotateKey(port, op.value.plaintext, "ci-runner")
    assert.equal(rotated.kind, "ok")
    if (rotated.kind !== "ok") return
    assert.notEqual(rotated.value.plaintext, svc.value.plaintext)

    /* the old material is dead in the same write */
    const dead = await listKeys(port, svc.value.plaintext)
    assert.equal(dead.kind, "unauthorized")
    const alive = await listKeys(port, op.value.plaintext)
    assert.equal(alive.kind, "ok")

    /* the last operator key never leaves, even while service keys remain */
    const trapped = await revokeKey(port, op.value.plaintext, "operator-main")
    assert.equal(trapped.kind, "conflict")
    if (trapped.kind === "conflict") assert.match(trapped.message, /last operator key/)

    /* service keys come and go freely */
    const gone = await revokeKey(port, op.value.plaintext, "ci-runner")
    assert.equal(gone.kind, "ok")

    /* but the ring itself never empties */
    const last = await revokeKey(port, op.value.plaintext, "operator-main")
    assert.equal(last.kind, "conflict")
    if (last.kind === "conflict") assert.match(last.message, /last key/)

    /* and the refused key still answers — the refusal changed nothing */
    const still = await listKeys(port, op.value.plaintext)
    assert.equal(still.kind, "ok")
  })
})

test("a missing server is unavailable, honestly", async () => {
  const outcome = await listKeys(1, "") /* port 1: nothing listens there */
  assert.equal(outcome.kind, "unavailable")
  assert.match(outcomeLine(outcome), /is the fleet serving/)
})

test("a pre-keyring binary's 404 is named for what it is", async () => {
  const server = createServer((_req, res) => {
    res.writeHead(404, { "content-type": "application/json" })
    res.end(JSON.stringify({ error: { message: "unknown path", type: "invalid_request_error" } }))
  })
  await withServer(server, async (port) => {
    const outcome = await listKeys(port, "")
    assert.equal(outcome.kind, "pre-keyring")
    assert.match(outcomeLine(outcome), /predates the keyring/)
  })
})

test("unparseable answers are named rather than throwing", async () => {
  const server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html" })
    res.end("<html>not radiance</html>")
  })
  await withServer(server, async (port) => {
    const outcome = await listKeys(port, "")
    assert.equal(outcome.kind, "error")
    if (outcome.kind === "error") assert.match(outcome.message, /not json/)
  })
})
