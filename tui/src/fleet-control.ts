import { type ChildProcess, spawn } from "node:child_process"
import { PATHS } from "./config.ts"

/** The production fleet has exactly one owner: empyrean-fleet.service. Starting it through
 * the serve script here would create a second, unsupervised control plane competing for the
 * same pid/meta files — the 2026-12-19 orphaned-fleet incident. Single-model development
 * servers still use startRadianceServer; fleet-native activations use this. */
export function startSupervisedFleet(
  onOutput: (line: string) => void,
  onDone: (code: number) => void,
): ChildProcess {
  const child = spawn(PATHS.systemctlBin, ["--user", "start", PATHS.fleetUnit], {
    stdio: ["ignore", "pipe", "pipe"],
  })
  const pump = (buf: Buffer) => {
    for (const l of buf.toString("utf8").split("\n")) {
      if (l.trim()) onOutput(l.trim())
    }
  }
  child.stdout?.on("data", pump)
  child.stderr?.on("data", pump)
  child.on("error", (err: Error) => {
    onOutput(`empyrean fleet service failed to start: ${err.message}`)
    onDone(1)
  })
  child.on("close", (code) => onDone(code ?? 1))
  return child
}
