import { spawn } from "node:child_process"
import { createInterface } from "node:readline"

import { isCompletedTaskWake, parseJsonEvents } from "./task-e2e-analysis.mjs"
import { killTree } from "./task-e2e-process.mjs"

export function driveWakeParent({ senpiBin, mockProviderEntry, scenario, env, pids }) {
  const child = spawn(
    senpiBin,
    [
      "-e",
      mockProviderEntry,
      "--mode",
      "rpc",
      "--provider",
      "omo-mock",
      "--model",
      "mock-1",
      "--session-dir",
      scenario.sessionDir,
    ],
    { cwd: scenario.sandbox.cwd, env, stdio: ["pipe", "pipe", "pipe"] },
  )
  if (typeof child.pid === "number") pids.push(child.pid)
  return new Promise((resolve) => {
    const events = []
    let stderr = ""
    let sawWake = false
    let wakeTurnEnded = false
    const deadline = setTimeout(() => {
      if (child.pid !== undefined) killTree(child.pid)
    }, 120_000)
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString()
    })
    // A print-mode parent quits as soon as its scripted prompt settles. RPC stays live at idle
    // without submitting a second prompt or holding an artificial tool call open.
    createInterface({ input: child.stdout }).on("line", (line) => {
      for (const event of parseJsonEvents(line)) {
        events.push(event)
        if (isCompletedTaskWake(event)) sawWake = true
        if (sawWake && event.type === "agent_end" && !wakeTurnEnded) {
          wakeTurnEnded = true
          child.stdin.end()
        }
      }
    })
    child.stdin.on("error", (error) => {
      stderr += String(error)
    })
    child.on("error", (error) => {
      stderr += String(error)
    })
    child.on("close", (status, signal) => {
      clearTimeout(deadline)
      resolve({ run: { status, signal, stderr }, events, wakeTurnEnded })
    })
    child.stdin.write(
      `${JSON.stringify({
        type: "prompt",
        message: "spawn a background child and keep working",
      })}\n`,
    )
  })
}
