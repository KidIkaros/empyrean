import assert from "node:assert/strict"
import { createServer, type Server } from "node:http"
import test from "node:test"

import { streamChatCompletion } from "../src/system.ts"

/* The operator's actual conversation path: SSE streaming, TTFT truth, usage
 * extraction, error translation. A stub SSE server speaks the real wire format —
 * the pins read behavior, never implementation. */

interface StubStream {
  server: Server
  port: number
  close: () => Promise<void>
}

async function startSseStub(script: (req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse) => void): Promise<StubStream> {
  const server = createServer(script)
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r))
  const addr = server.address()
  if (!addr || typeof addr === "string") throw new Error("no bind")
  return { server, port: addr.port, close: () => new Promise<void>((r) => server.close(() => r())) }
}

function sseLines(res: import("node:http").ServerResponse, frames: unknown[]) {
  res.writeHead(200, { "content-type": "text/event-stream" })
  for (const f of frames) {
    res.write(`data: ${typeof f === "string" ? f : JSON.stringify(f)}\n\n`)
  }
  res.write("data: [DONE]\n\n")
  res.end()
}

function collect() {
  const deltas: string[] = []
  let done: { ttftMs: number; totalMs: number; tokens: number; reasoningTokens: number; tokPerSec: number } | null = null
  let error: string | null = null
  return {
    deltas,
    get done() {
      return done
    },
    get error() {
      return error
    },
    cb: {
      onDelta: (t: string) => deltas.push(t),
      onDone: (s: { ttftMs: number; totalMs: number; tokens: number; reasoningTokens: number; tokPerSec: number }) => {
        done = s
      },
      onError: (m: string) => {
        error = m
      },
    },
  }
}

test("a streamed reply arrives delta-by-delta with honest TTFT and token accounting", async () => {
  const stub = await startSseStub((req, res) => {
    if (req.url === "/v1/chat/completions") {
      sseLines(res, [
        { choices: [{ delta: { content: "the " } }] },
        { choices: [{ delta: { content: "fleet " } }] },
        { choices: [{ delta: { content: "answers" } }] },
        { usage: { completion_tokens: 3, completion_tokens_details: { reasoning_tokens: 11 } }, choices: [{ delta: {} }] },
      ])
      return
    }
    res.writeHead(404).end()
  })
  try {
    const c = collect()
    await streamChatCompletion(
      { baseUrl: `http://127.0.0.1:${stub.port}/v1`, apiKey: "", model: "m", messages: [{ role: "user", content: "hi" }] },
      c.cb,
    )
    assert.deepEqual(c.deltas, ["the ", "fleet ", "answers"], "every delta flows in order")
    assert.ok(c.done, "completion stats land")
    assert.equal(c.done!.tokens, 3, "usage tokens win over delta counting")
    assert.equal(c.done!.reasoningTokens, 11, "reasoning extraction reaches the operator")
    assert.ok(c.done!.ttftMs >= 0)
    assert.ok(c.done!.tokPerSec > 0)
    assert.equal(c.error, null)
  } finally {
    await stub.close()
  }
})

test("an HTTP refusal surfaces the engine's own message, never a bare status", async () => {
  const stub = await startSseStub((req, res) => {
    res.writeHead(503, { "content-type": "application/json" })
    res.end(JSON.stringify({ error: { message: "the chosen resident is still loading" } }))
  })
  try {
    const c = collect()
    await streamChatCompletion(
      { baseUrl: `http://127.0.0.1:${stub.port}/v1`, apiKey: "", model: "m", messages: [] },
      c.cb,
    )
    assert.ok(c.error, "error surfaces")
    assert.ok(c.error.includes("503"), c.error)
    assert.ok(c.error.includes("still loading"), `the engine's words reach the operator: ${c.error}`)
    assert.equal(c.done, null, "no success may be reported on a refusal")
  } finally {
    await stub.close()
  }
})

test("a dead server produces an error, never a hang and never a throw", async () => {
  const c = collect()
  await streamChatCompletion(
    { baseUrl: "http://127.0.0.1:1/v1", apiKey: "", model: "m", messages: [] },
    c.cb,
  )
  assert.ok(c.error, "connection refusal becomes an error message")
  assert.equal(c.done, null)
})

test("the request carries stream_options usage — the contract the accounting depends on", async () => {
  let seenBody = ""
  const stub = await startSseStub((req, res) => {
    const chunks: Buffer[] = []
    req.on("data", (c: Buffer) => chunks.push(c))
    req.on("end", () => {
      seenBody = Buffer.concat(chunks).toString()
      sseLines(res, [{ choices: [{ delta: { content: "x" } }] }])
    })
  })
  try {
    const c = collect()
    await streamChatCompletion(
      { baseUrl: `http://127.0.0.1:${stub.port}/v1`, apiKey: "k", model: "disciplined", messages: [{ role: "user", content: "q" }], reasoningEffort: "medium" },
      c.cb,
    )
    const sent = JSON.parse(seenBody)
    assert.equal(sent.stream, true)
    assert.deepEqual(sent.stream_options, { include_usage: true })
    assert.equal(sent.reasoning_effort, "medium", "the reasoning dial reaches the wire")
    assert.equal(sent.model, "disciplined")
  } finally {
    await stub.close()
  }
})

test("fragmented SSE frames reassemble across chunk boundaries", async () => {
  const frame = JSON.stringify({ choices: [{ delta: { content: "reassembled" } }] })
  const wire = `data: ${frame}\n\ndata: [DONE]\n\n`
  const stub = await startSseStub((req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" })
    // split the wire at hostile boundaries — inside the json, inside the data: prefix
    let i = 0
    const pieces = [7, 3, 40, 1, 100]
    const writeNext = () => {
      while (i < wire.length) {
        const n = pieces[i % pieces.length]
        const piece = wire.slice(i, i + n)
        i += n
        if (!res.write(piece)) {
          res.once("drain", writeNext)
          return
        }
      }
      res.end()
    }
    writeNext()
  })
  try {
    const c = collect()
    await streamChatCompletion(
      { baseUrl: `http://127.0.0.1:${stub.port}/v1`, apiKey: "", model: "m", messages: [] },
      c.cb,
    )
    assert.deepEqual(c.deltas, ["reassembled"], "tcp fragmentation must not corrupt the frame parse")
  } finally {
    await stub.close()
  }
})
