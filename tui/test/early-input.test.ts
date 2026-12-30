import test from "node:test"
import assert from "node:assert/strict"
import { createEarlyInput } from "../src/early-input.ts"

function fakeInput() {
  const listeners: ((chunk: Uint8Array) => void)[] = []
  const rawModes: boolean[] = []
  let resumed = 0
  let paused = 0
  return {
    stream: {
      isTTY: true,
      setRawMode: (mode: boolean) => { rawModes.push(mode) },
      on: (_event: "data", listener: (chunk: Uint8Array) => void) => { listeners.push(listener) },
      resume: () => { resumed++ },
      pause: () => { paused++ },
    },
    emit: (text: string) => { for (const l of listeners) l(new TextEncoder().encode(text)) },
    rawModes,
    counts: () => ({ resumed, paused }),
  }
}

test("early input buffers keys until the app attaches and then flushes them in order", () => {
  const f = fakeInput()
  const early = createEarlyInput(f.stream)
  early.start()
  assert.deepEqual(f.rawModes, [true])
  f.emit("1")
  f.emit("2")
  const seen: string[] = []
  early.on("data", (chunk) => seen.push(new TextDecoder().decode(chunk)))
  assert.deepEqual(seen, [], "keys must wait for flush after runApp returns")
  early.flush()
  assert.deepEqual(seen, ["1", "2"])
  f.emit("3")
  assert.deepEqual(seen, ["1", "2", "3"])
  early.flush()
  assert.deepEqual(seen, ["1", "2", "3"], "flush is one-shot")
})

test("early input restores raw mode and pauses when startup fails", () => {
  const f = fakeInput()
  const early = createEarlyInput(f.stream)
  early.start()
  early.restore()
  assert.deepEqual(f.rawModes, [true, false])
  assert.deepEqual(f.counts(), { resumed: 1, paused: 1 })
})
