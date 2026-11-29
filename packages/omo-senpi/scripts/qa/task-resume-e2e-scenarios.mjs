#!/usr/bin/env node
// Scripted parent turns + token contract for task-resume-e2e.mjs (lane-private). Child turns are
// content-routed inside task-resume-e2e-mock-provider.ts; these tokens MUST mirror the provider's
// constants (resume-e2e-runtime.test.mjs pins the equality).
import { waitForFileCommand, waitForRecordStatusCommand } from "./resume-e2e-runtime.mjs"

export const CONTINUATION_MARKER = "interrupted by a host process restart"
export const PING_TOKEN = "RESUME_PING_TOKEN"
export const PONG_TOKEN = "RESUME_PONG_TOKEN"
export const MIDTURN_CONTINUED_TOKEN = "MIDTURN_CONTINUED_TOKEN"
export const FINISHED_CHILD_TOKEN = "FINISHED_CHILD_DONE"

const wait = (command) => ({
  type: "tool_call",
  name: "eval",
  arguments: {
    language: "js",
    summary: "Wait for the QA checkpoint",
    code: `const result = await tool.bash({ command: ${JSON.stringify(command)} }); print(result.text)`,
  },
})
const text = (value) => ({ type: "text", text: value })
const steer = (to) => ({
  type: "tool_call",
  name: "task_send",
  arguments: { to, message: `${PING_TOKEN} post-resume steerability probe` },
})
const spawnBackground = (prompt, name) => ({
  type: "tool_call",
  name: "task",
  arguments: { category: "mockcat", prompt, run_in_background: true, name },
})

export const RESUME_OMO_CONFIG = {
  categories: {
    mockcat: { description: "Local mock category pinned to the mock provider.", model: "omo-mock/mock-1" },
  },
}

export function resumeOmoConfig(taskOverrides) {
  return taskOverrides === undefined ? RESUME_OMO_CONFIG : { ...RESUME_OMO_CONFIG, task: taskOverrides }
}

// Run 1: spawn the mid-turn child and the finished child, then hold until the driver has observed
// both required states (midchild owns an assistant message, finchild completed) and releases the quit.
export function happyRun1Script(sentinel) {
  return {
    parentSteps: [
      spawnBackground("midturn-child first unit", "midchild"),
      spawnBackground("finished-child second unit", "finchild"),
      wait(waitForFileCommand(sentinel)),
      text("run one settled, quitting"),
    ],
  }
}

// Run 2 (resume same session): steer the revived finished child with a unique probe, then hold
// until the driver observes the mid-turn child's continuation landing.
export function happyRun2Script(sentinel) {
  return {
    parentSteps: [steer("finchild"), wait(waitForFileCommand(sentinel)), text("run two settled, quitting")],
  }
}

// The doomed child must still be RUNNING when task_cancel lands (a completed child is a cancel
// noop), so it follows the mid-turn route: instant read, then a model-level hang.
export function cancelRun1Script(sentinel) {
  return {
    parentSteps: [
      spawnBackground("midturn-child doomed unit", "cancelchild"),
      { type: "tool_call", name: "task_cancel", arguments: { name: "cancelchild" } },
      spawnBackground("finished-child cancel witness", "cancelwitness"),
      wait(waitForFileCommand(sentinel)),
      text("cancel run settled, quitting"),
    ],
  }
}

export function killRun1Script(sentinel) {
  return {
    parentSteps: [
      spawnBackground("finished-child external kill target", "killchild"),
      spawnBackground("finished-child kill witness", "killwitness"),
      wait(waitForFileCommand(sentinel)),
      text("kill run settled, quitting"),
    ],
  }
}

// Cap-1 LRU lane: the agent-side record wait guarantees lruone is a terminal idle resident before
// lrutwo's spawn forces the eviction (only terminal idle residents are evictable).
export function lruRun1Script(sandbox, sentinel) {
  return {
    parentSteps: [
      spawnBackground("lru-child oldest unit", "lruone"),
      wait(waitForRecordStatusCommand(sandbox, "lruone", "completed")),
      spawnBackground("lru-child newest unit", "lrutwo"),
      wait(waitForFileCommand(sentinel)),
      text("lru run settled, quitting"),
    ],
  }
}

export function ttlRun1Script(sandbox, sentinel) {
  return {
    parentSteps: [
      spawnBackground("ttl-child expiring unit", "ttlchild"),
      spawnBackground("midturn-child ttl witness", "ttlwitness"),
      wait(waitForRecordStatusCommand(sandbox, "ttlchild", "completed")),
      wait(waitForFileCommand(sentinel)),
      text("ttl run settled, quitting"),
    ],
  }
}

// Resume verification runs need no child spawns; the hold lets the witness continuation land.
export function resumeProbeScript(sentinel, completedWitness) {
  return {
    parentSteps: [
      // Completed tasks revive on task_send, not merely on reopening their parent.
      ...(completedWitness === undefined ? [] : [steer(completedWitness)]),
      wait(waitForFileCommand(sentinel)),
      text("resume probe settled, quitting"),
    ],
  }
}

export const UNRELATED_SESSION_SCRIPT = {
  parentSteps: [text("unrelated session boot complete")],
}
