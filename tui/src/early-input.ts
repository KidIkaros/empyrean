import { writeSync } from "node:fs"

export interface EarlyInputStream {
  readonly isTTY?: boolean
  readonly fd?: number
  setRawMode?(mode: boolean): unknown
  on(event: "data", listener: (chunk: Uint8Array) => void): unknown
  write?(bytes: string | Uint8Array): unknown
  resume(): unknown
  pause(): unknown
}

/**
 * Buffers terminal input while startup work runs, before the TUI attaches its key reader.
 * A legacy TUI startup scans drives and logs for a few seconds; keys typed in that window
 * must arrive once the app starts instead of being dropped by the canonical terminal line.
 */
export function createEarlyInput(input: EarlyInputStream) {
  let listener: ((chunk: Uint8Array) => void) | null = null
  const pending: Uint8Array[] = []
  let started = false
  let flushed = false
  let rawOn = false

  const onData = (chunk: Uint8Array) => {
    if (!flushed) {
      pending.push(chunk)
      return
    }
    listener?.(chunk)
  }

  const api = {
    isTTY: input.isTTY,
    setRawMode: (mode: boolean) => {
      if (input.setRawMode) return input.setRawMode(mode)
      return undefined
    },
    on: (event: "data", next: (chunk: Uint8Array) => void) => {
      if (event === "data") listener = next
      return api
    },
    removeListener: (event: "data", target: (chunk: Uint8Array) => void) => {
      if (event === "data" && listener === target) listener = null
      return api
    },
    off: (event: "data", target: (chunk: Uint8Array) => void) => {
      if (event === "data" && listener === target) listener = null
      return api
    },
    write: (bytes: string | Uint8Array) => {
      if (input.write) return input.write(bytes)
      if (input.fd !== undefined) {
        return typeof bytes === "string" ? writeSync(input.fd, bytes) : writeSync(input.fd, bytes)
      }
      return undefined
    },
    resume: () => input.resume(),
    pause: () => input.pause(),
  }

  /** Takes raw ownership of the terminal as soon as the legacy TUI start is chosen. */
  function start() {
    if (started) return
    started = true
    if (input.isTTY && input.setRawMode) {
      input.setRawMode(true)
      rawOn = true
    }
    input.on("data", onData)
    input.resume()
  }

  /** Delivers every buffered chunk to the listener runApp attached, then passes keys live. */
  function flush() {
    if (flushed) return
    flushed = true
    const queued = pending.splice(0)
    for (const chunk of queued) listener?.(chunk)
  }

  /** Puts the terminal back when startup fails before runApp can own it. */
  function restore() {
    if (rawOn && input.setRawMode) {
      input.setRawMode(false)
      rawOn = false
    }
    input.pause()
  }

  return { ...api, start, flush, restore }
}
