import { describe, expect, jest, onTestFinished, test } from "bun:test"
import { mkdirSync, mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setImmediate } from "node:timers/promises"
import {
  createAtomicClient,
  createLocalRecordingPort,
  openAtomicRecordingJournal,
  type AtomicRecordingEvent,
  type AtomicRecordingSession,
  type AtomicSpawnOutcome,
} from "@oh-my-opencode/atomic-core"
import { removeTree } from "../../../../../test-support/remove-tree"
import { FakeExtensionAPI } from "../../../test-support/fake-extension-api"
import { atomicRecordingOwner, registerPiRecording } from "./recording"

describe("Atomic recording ownership in Senpi", () => {
  test.each([
    { loaded: undefined, owner: "unavailable" },
    { loaded: ["/src/atomic-adapter/plugin/omo.js"], owner: "omo" },
    { loaded: ["/agent/extensions/atomic-hooks.ts"], owner: "external" },
    { loaded: ["/agent/extensions/atomic-unrecognized.ts"], owner: "unavailable" },
    { loaded: ["/agent/extensions/atomic-hooks.ts", "/repo/extensions/atomic-hooks.ts"], owner: "unavailable" },
  ])(
    "#given Pi hook installation #when resolving live inventory $loaded #then ownership is $owner",
    ({ loaded, owner }) => {
      // given
      const installed = ["pi"]

      // when
      const resolved = atomicRecordingOwner("auto", installed, loaded)

      // then
      expect(resolved).toBe(owner)
    },
  )
})

test.each([
  { kind: "session switch", reason: "resume", closed: false, budget: 3500 },
  { kind: "explicit session close", reason: "quit", closed: true, budget: 3500 },
  { kind: "process quit", reason: "quit", closed: false, budget: 3000 },
] as const)("Atomic $kind applies its own drain budget", async ({ reason, closed, budget }) => {
  const cwd = mkdtempSync(join(tmpdir(), "atomic-drain-test-"))
  onTestFinished(() => removeTree(cwd, { maxRetries: 10, retryDelay: 100 }))
  const path = join(cwd, "journal.sqlite")
  const journal = await openAtomicRecordingJournal(path)
  const held = Promise.withResolvers<AtomicSpawnOutcome>()
  let shutdown: Promise<unknown> | undefined
  try {
    // given a claimed hook and an end hook that will queue behind it
    mkdirSync(join(cwd, ".atomic"))
    const started = Promise.withResolvers<AbortSignal>()
    const dispatched: string[] = []
    const success = { kind: "exited", exitCode: 0, stdout: "", stderr: "" } as const
    const client = createAtomicClient({
      executable: "atomic",
      environment: {},
      version: { major: 0, minor: 22, patch: 1, text: "0.22.1" },
      spawn: async ({ args, signal }) => {
        dispatched.push(args[3] ?? "missing verb")
        if (args[3] !== "session-start" || signal === undefined) return success
        const abort = () => held.resolve({ kind: "cancelled" })
        signal.addEventListener("abort", abort, { once: true })
        started.resolve(signal)
        try {
          return await held.promise
        } finally {
          signal.removeEventListener("abort", abort)
        }
      },
    })
    const pi = new FakeExtensionAPI()
    pi.cwd = cwd
    const noOp = () => undefined
    const port = createLocalRecordingPort({
      client,
      repository: cwd,
      journal,
      acquireLock: async () => noOp,
      invalidateContext: noOp,
      warn: noOp,
    })
    const recorder = registerPiRecording(pi, {
      port,
      close: port.close,
      logger: { info: noOp, warn: noOp, error: noOp },
      checkout: cwd,
      repository: cwd,
      timeoutMs: 10_000,
      resolveOwner: () => "omo",
    })
    const surface = {
      cwd,
      agentDir: cwd,
      sessionManager: { getSessionId: () => "old", getEntries: () => [], getBranch: () => [] },
    }
    await pi.dispatch("session_start", { type: "session_start", reason: "startup" }, surface)
    const signal = await started.promise
    jest.useFakeTimers()

    // when the host shuts down the session and its drain window expires
    let settled = false
    shutdown = pi
      .dispatch("session_shutdown", { type: "session_shutdown", reason, ...(closed ? { closed } : {}) }, surface)
      .then(() => recorder.finish())
      .then(() => {
        settled = true
      })
    jest.advanceTimersByTime(budget - 1)
    await Promise.resolve()
    await Promise.resolve()
    expect(settled).toBe(false)
    expect(signal.aborted).toBe(false)
    jest.advanceTimersByTime(1)

    // then the expired window preserves both durable states without dispatching past the head
    const quitting = reason === "quit" && !closed
    expect(signal.aborted).toBe(quitting)
    await shutdown
    expect(settled).toBe(true)
    expect(dispatched).toEqual(["session-start"])
    const reopened = await openAtomicRecordingJournal(path)
    try {
      expect(reopened.entries(cwd).map(({ event, state }) => [event.verb, state])).toEqual([
        ["session-start", "in_flight"],
        ["session-end", "queued"],
      ])
    } finally {
      reopened.close()
    }
  } finally {
    jest.useRealTimers()
    held.resolve({ kind: "exited", exitCode: 0, stdout: "", stderr: "" })
    await shutdown
    await setImmediate()
    journal.close()
  }
})

test("registerPiRecording runs beforeClose before close only on process quit, keeping backend open across resume", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "atomic-before-close-"))
  onTestFinished(() => removeTree(cwd, { maxRetries: 10, retryDelay: 100 }))
  const pi = new FakeExtensionAPI()
  pi.cwd = cwd
  const order: string[] = []
  const recorder = registerPiRecording(pi, {
    port: {
      record: async () => "queued" as const,
      flush: async () => ({
        started: true,
        pending: 0,
        blocked: false,
        ended: true,
        turnOpen: false,
        correlation: "complete",
        ackedVerbs: ["session-start", "session-end"],
      }),
      close: async () => {},
    },
    beforeClose: async () => {
      order.push("beforeClose")
    },
    close: async () => {
      order.push("close")
    },
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    checkout: cwd,
    repository: cwd,
    timeoutMs: 1000,
    resolveOwner: () => "omo",
  })

  await pi.dispatch("session_shutdown", { type: "session_shutdown", reason: "resume" }, { cwd, agentDir: cwd })
  await recorder.finish()
  expect(order).toEqual([])

  await pi.dispatch("session_shutdown", { type: "session_shutdown", reason: "quit" }, { cwd, agentDir: cwd })
  await recorder.finish()
  expect(order).toEqual(["beforeClose", "close"])
})

test("#given two active sessions in one host #when both close without quitting #then the shared backend stays open for a later session until process quit", async () => {
  // given
  const cwd = mkdtempSync(join(tmpdir(), "atomic-multisession-rec-"))
  onTestFinished(() => removeTree(cwd, { maxRetries: 10, retryDelay: 100 }))
  const pi = new FakeExtensionAPI()
  pi.cwd = cwd
  const recorded: Array<{ sessionId: string; verb: string; payload: Record<string, unknown> }> = []
  const flushed: string[] = []
  let closeCalls = 0
  let beforeCloseCalls = 0
  const recorder = registerPiRecording(pi, {
    port: {
      record: async (session: AtomicRecordingSession, event: AtomicRecordingEvent) => {
        recorded.push({
          sessionId: session.sessionId,
          verb: event.verb,
          payload: event.payload as Record<string, unknown>,
        })
        return "queued" as const
      },
      flush: async (session: AtomicRecordingSession) => {
        flushed.push(session.sessionId)
        return {
          started: true,
          pending: 0,
          blocked: false,
          ended: true,
          turnOpen: false,
          correlation: "complete",
          ackedVerbs: ["session-start", "session-end"],
        }
      },
      close: async () => {},
    },
    beforeClose: async () => {
      beforeCloseCalls += 1
    },
    close: async () => {
      closeCalls += 1
    },
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    checkout: cwd,
    repository: cwd,
    timeoutMs: 1000,
    resolveOwner: () => "omo",
  })
  const makeCtx = (id: string, entries: unknown[] = []) => ({
    cwd,
    agentDir: cwd,
    sessionManager: { getSessionId: () => id, getEntries: () => entries, getBranch: () => entries },
  })
  const ctxA = makeCtx("sess-a")
  const turnB = [{ type: "message", id: "u-b1", message: { role: "user" } }]
  const ctxB = makeCtx("sess-b", turnB)
  const ctxC = makeCtx("sess-c")

  // when
  await pi.dispatch("session_start", { type: "session_start", source: "startup" }, ctxA)
  await pi.dispatch("session_start", { type: "session_start", source: "startup" }, ctxB)
  await pi.dispatch("session_shutdown", { type: "session_shutdown", reason: "quit", closed: true }, ctxA)
  await recorder.finish()

  // then: session A flushed & ended without closing the shared backend
  expect(flushed).toEqual(["sess-a"])
  expect(beforeCloseCalls).toBe(0)
  expect(closeCalls).toBe(0)

  // when: session B runs a turn with expanded mutating tool names and closes without quitting the host
  await pi.dispatch("before_agent_start", { trigger: "prompt", prompt: "apply patch" }, makeCtx("sess-b"))
  await pi.dispatch("message_start", { message: { role: "assistant" } }, ctxB)
  await pi.dispatch(
    "tool_execution_start",
    { toolName: "apply_patch", toolCallId: "tc-1", args: { path: "a.ts" } },
    ctxB,
  )
  await pi.dispatch(
    "tool_execution_end",
    {
      toolName: "apply_patch",
      toolCallId: "tc-1",
      isError: false,
      result: { content: [{ type: "text", text: "ok" }] },
    },
    ctxB,
  )
  await pi.dispatch("tool_execution_start", { toolName: "multiedit", toolCallId: "tc-2", args: {} }, ctxB)
  await pi.dispatch(
    "tool_execution_end",
    { toolName: "multiedit", toolCallId: "tc-2", isError: false, result: "x".repeat(9000) },
    ctxB,
  )
  await pi.dispatch("tool_execution_start", { toolName: "read", toolCallId: "tc-3", args: {} }, ctxB)
  await pi.dispatch("tool_execution_end", { toolName: "read", toolCallId: "tc-3", isError: false }, ctxB)
  await pi.dispatch("agent_settled", {}, ctxB)
  await pi.dispatch("session_shutdown", { type: "session_shutdown", reason: "quit", closed: true }, ctxB)
  await recorder.finish()

  // then: session B recorded its full turn, and the surviving host keeps the shared backend open
  const sessionBVerbs = recorded.filter((entry) => entry.sessionId === "sess-b").map((entry) => entry.verb)
  expect(sessionBVerbs).toEqual([
    "session-start",
    "user-prompt",
    "before-tool",
    "after-tool",
    "before-tool",
    "after-tool",
    "before-tool",
    "after-tool",
    "stop",
    "session-end",
  ])
  const afterTools = recorded.filter((entry) => entry.sessionId === "sess-b" && entry.verb === "after-tool")
  expect(afterTools.map((entry) => [entry.payload["tool_name"], entry.payload["modified_files"]])).toEqual([
    ["apply_patch", true],
    ["multiedit", true],
    ["read", false],
  ])
  expect(afterTools[0]?.payload["tool_input"]).toEqual({ path: "a.ts" })
  expect(afterTools[0]?.payload["tool_output"]).toBe("ok")
  expect(typeof afterTools[1]?.payload["tool_output"]).toBe("string")
  expect((afterTools[1]?.payload["tool_output"] as string).length).toBeLessThanOrEqual(8192)
  expect((afterTools[1]?.payload["tool_output"] as string).endsWith("...[truncated]")).toBe(true)
  expect(beforeCloseCalls).toBe(0)
  expect(closeCalls).toBe(0)

  // when: a third session starts on the surviving host and then the host process quits
  await pi.dispatch("session_start", { type: "session_start", source: "startup" }, ctxC)
  await pi.dispatch("session_shutdown", { type: "session_shutdown", reason: "quit" }, ctxC)
  await recorder.finish()

  // then: session C recorded and process quit closed the shared backend once
  expect(recorded.filter((entry) => entry.sessionId === "sess-c").map((entry) => entry.verb)).toEqual([
    "session-start",
    "session-end",
  ])
  expect(beforeCloseCalls).toBe(1)
  expect(closeCalls).toBe(1)
})

test("#given a hung beforeClose callback #when session_shutdown runs #then beforeClose is bounded and close still receives remaining budget", async () => {
  // given
  const cwd = mkdtempSync(join(tmpdir(), "atomic-before-close-budget-"))
  onTestFinished(() => removeTree(cwd, { maxRetries: 10, retryDelay: 100 }))
  const pi = new FakeExtensionAPI()
  pi.cwd = cwd
  const closeBudgets: number[] = []
  const warnings: unknown[] = []
  const neverResolves = new Promise<void>(() => {})
  const recorder = registerPiRecording(pi, {
    port: {
      record: async () => "queued" as const,
      flush: async () => ({
        started: true,
        pending: 0,
        blocked: false,
        ended: true,
        turnOpen: false,
        correlation: "complete",
        ackedVerbs: ["session-start", "session-end"],
      }),
      close: async () => {},
    },
    beforeClose: () => neverResolves,
    close: async ({ timeoutMs }) => {
      closeBudgets.push(timeoutMs)
    },
    logger: { info: () => {}, warn: (...args: unknown[]) => warnings.push(args), error: () => {} },
    checkout: cwd,
    repository: cwd,
    timeoutMs: 1000,
    resolveOwner: () => "omo",
  })

  jest.useFakeTimers()
  try {
    // when
    const shuttingDown = pi
      .dispatch("session_shutdown", { type: "session_shutdown", reason: "quit" }, { cwd, agentDir: cwd })
      .then(() => recorder.finish())
    await Promise.resolve()
    jest.advanceTimersByTime(2500)
    await shuttingDown

    // then
    expect(closeBudgets).toHaveLength(1)
    expect(closeBudgets[0]).toBe(500)
    expect(warnings).toHaveLength(1)
  } finally {
    jest.useRealTimers()
  }
})

test("#given an active session #when session_shutdown fires with reason reload #then session-end is NOT emitted while normal shutdown emits session-end", async () => {
  // given
  const cwd = mkdtempSync(join(tmpdir(), "atomic-reload-shutdown-"))
  onTestFinished(() => removeTree(cwd, { maxRetries: 10, retryDelay: 100 }))
  const pi = new FakeExtensionAPI()
  pi.cwd = cwd
  const recorded: Array<{ sessionId: string; verb: string; payload: Record<string, unknown> }> = []
  const flushed: string[] = []
  const recorder = registerPiRecording(pi, {
    port: {
      record: async (session, event) => {
        recorded.push({
          sessionId: session.sessionId,
          verb: event.verb,
          payload: event.payload as Record<string, unknown>,
        })
        return "queued" as const
      },
      flush: async (session) => {
        flushed.push(session.sessionId)
        return {
          started: true,
          pending: 0,
          blocked: false,
          ended: false,
          turnOpen: false,
          correlation: "complete",
          ackedVerbs: ["session-start"],
        }
      },
      close: async () => {},
    },
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    checkout: cwd,
    repository: cwd,
    timeoutMs: 1000,
    resolveOwner: () => "omo",
  })
  const makeCtx = (id: string) => ({
    cwd,
    agentDir: cwd,
    sessionManager: { getSessionId: () => id, getEntries: () => [], getBranch: () => [] },
  })
  const ctxReload = makeCtx("sess-reload")
  const ctxNormal = makeCtx("sess-normal")

  // when: reload shutdown fires for sess-reload and normal shutdown fires for sess-normal
  await pi.dispatch("session_start", { type: "session_start", reason: "startup" }, ctxReload)
  await pi.dispatch("session_shutdown", { type: "session_shutdown", reason: "reload" }, ctxReload)
  await pi.dispatch("session_start", { type: "session_start", reason: "startup" }, ctxNormal)
  await pi.dispatch("session_shutdown", { type: "session_shutdown", reason: "quit", closed: true }, ctxNormal)
  await recorder.finish()

  // then: sess-reload flushed without emitting session-end, while sess-normal emitted session-end
  expect(recorded.filter((entry) => entry.sessionId === "sess-reload").map((entry) => entry.verb)).toEqual([
    "session-start",
  ])
  expect(flushed).toContain("sess-reload")
  expect(recorded.filter((entry) => entry.sessionId === "sess-normal").map((entry) => entry.verb)).toEqual([
    "session-start",
    "session-end",
  ])
})

test("#given a reloaded runner #when session_start fires with reason reload #then source is resume and subsequent turns record on the same session", async () => {
  // given
  const cwd = mkdtempSync(join(tmpdir(), "atomic-reload-resume-"))
  onTestFinished(() => removeTree(cwd, { maxRetries: 10, retryDelay: 100 }))
  const pi = new FakeExtensionAPI()
  pi.cwd = cwd
  const recorded: Array<{ sessionId: string; verb: string; payload: Record<string, unknown> }> = []
  registerPiRecording(pi, {
    port: {
      record: async (session, event) => {
        recorded.push({
          sessionId: session.sessionId,
          verb: event.verb,
          payload: event.payload as Record<string, unknown>,
        })
        return "queued" as const
      },
      flush: async () => ({
        started: true,
        pending: 0,
        blocked: false,
        ended: false,
        turnOpen: false,
        correlation: "complete",
        ackedVerbs: ["session-start", "user-prompt", "stop"],
      }),
      close: async () => {},
    },
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    checkout: cwd,
    repository: cwd,
    timeoutMs: 1000,
    resolveOwner: () => "omo",
  })
  const makeCtx = (entries: unknown[] = []) => ({
    cwd,
    agentDir: cwd,
    sessionManager: { getSessionId: () => "sess-1", getEntries: () => entries, getBranch: () => entries },
  })

  // when: session_start fires with reason reload followed by a user turn
  await pi.dispatch("session_start", { type: "session_start", reason: "reload" }, makeCtx())
  await pi.dispatch("before_agent_start", { trigger: "prompt", prompt: "after reload" }, makeCtx())
  const withTurn = makeCtx([{ type: "message", id: "u-2", message: { role: "user" } }])
  await pi.dispatch("message_start", { message: { role: "assistant" } }, withTurn)
  await pi.dispatch("agent_settled", {}, withTurn)

  // then: session-start carries source "resume" and user-prompt + stop record cleanly
  expect(recorded.map((entry) => entry.verb)).toEqual(["session-start", "user-prompt", "stop"])
  expect(recorded[0]?.payload["source"]).toBe("resume")
  expect(recorded[1]?.payload["prompt"]).toBe("after reload")
})

test("#given beforeSessionStart returns alreadyStarted true #when session starts and runs a turn #then sessionAlreadyStarted is set, session-start is omitted, and turns record cleanly", async () => {
  // given
  const cwd = mkdtempSync(join(tmpdir(), "atomic-already-started-"))
  onTestFinished(() => removeTree(cwd, { maxRetries: 10, retryDelay: 100 }))
  const pi = new FakeExtensionAPI()
  pi.cwd = cwd
  const recorded: Array<{
    session: AtomicRecordingSession & { readonly sessionAlreadyStarted?: boolean }
    verb: string
  }> = []
  registerPiRecording(pi, {
    port: {
      record: async (session, event) => {
        recorded.push({
          session: session as AtomicRecordingSession & { readonly sessionAlreadyStarted?: boolean },
          verb: event.verb,
        })
        return "queued" as const
      },
      flush: async () => ({
        started: true,
        pending: 0,
        blocked: false,
        ended: false,
        turnOpen: false,
        correlation: "complete",
        ackedVerbs: ["user-prompt", "stop"],
      }),
      close: async () => {},
    },
    beforeSessionStart: async () => ({ alreadyStarted: true }),
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    checkout: cwd,
    repository: cwd,
    timeoutMs: 1000,
    resolveOwner: () => "omo",
  })
  const makeCtx = (entries: unknown[] = []) => ({
    cwd,
    agentDir: cwd,
    sessionManager: { getSessionId: () => "child-forked", getEntries: () => entries, getBranch: () => entries },
  })

  // when
  await pi.dispatch("session_start", { type: "session_start", reason: "startup" }, makeCtx())
  await pi.dispatch("before_agent_start", { trigger: "prompt", prompt: "child turn" }, makeCtx())
  const withTurn = makeCtx([{ type: "message", id: "u-child-1", message: { role: "user" } }])
  await pi.dispatch("message_start", { message: { role: "assistant" } }, withTurn)
  await pi.dispatch("agent_settled", {}, withTurn)
  await setImmediate()

  // then: no session-start emitted, and user-prompt + stop carry sessionAlreadyStarted: true
  expect(recorded.map((entry) => entry.verb)).toEqual(["user-prompt", "stop"])
  expect(recorded[0]?.session.sessionAlreadyStarted).toBe(true)
  expect(recorded[1]?.session.sessionAlreadyStarted).toBe(true)
})

test("#given recording degrades via ignored user-prompt or thrown error #when multiple turns occur #then a warning notice fires once per session", async () => {
  // given
  const cwd = mkdtempSync(join(tmpdir(), "atomic-degraded-warn-"))
  onTestFinished(() => removeTree(cwd, { maxRetries: 10, retryDelay: 100 }))
  const pi = new FakeExtensionAPI()
  pi.cwd = cwd
  const uiNotices: Array<{ message: string; type?: string }> = []
  const loggerWarnings: Array<{ message: string; details?: unknown }> = []
  let mode: "ignore" | "throw" = "ignore"
  registerPiRecording(pi, {
    port: {
      record: async (_session, event) => {
        if (event.verb === "session-start") return "queued" as const
        if (mode === "ignore" && event.verb === "user-prompt") return "ignored" as const
        if (mode === "throw") throw new Error("broker down")
        return "queued" as const
      },
      flush: async () => ({
        started: true,
        pending: 0,
        blocked: false,
        ended: false,
        turnOpen: false,
        correlation: "complete",
        ackedVerbs: [],
      }),
      close: async () => {},
    },
    logger: {
      info: () => {},
      warn: (message, details) => loggerWarnings.push({ message, details }),
      error: () => {},
    },
    checkout: cwd,
    repository: cwd,
    timeoutMs: 1000,
    resolveOwner: () => "omo",
  })
  const makeCtx = (id: string, entries: unknown[] = []) => ({
    cwd,
    agentDir: cwd,
    ui: {
      notify: (message: string, type?: string) => uiNotices.push({ message, type }),
    },
    sessionManager: { getSessionId: () => id, getEntries: () => entries, getBranch: () => entries },
  })

  // when: two turns on sess-ignored both get "ignored" for user-prompt
  await pi.dispatch("session_start", { type: "session_start" }, makeCtx("sess-ignored"))
  await pi.dispatch("before_agent_start", { trigger: "prompt", prompt: "turn 1" }, makeCtx("sess-ignored"))
  await pi.dispatch(
    "message_start",
    { message: { role: "assistant" } },
    makeCtx("sess-ignored", [{ type: "message", id: "u1", message: { role: "user" } }]),
  )
  await pi.dispatch("before_agent_start", { trigger: "prompt", prompt: "turn 2" }, makeCtx("sess-ignored"))
  await pi.dispatch(
    "message_start",
    { message: { role: "assistant" } },
    makeCtx("sess-ignored", [
      { type: "message", id: "u1", message: { role: "user" } },
      { type: "message", id: "u2", message: { role: "user" } },
    ]),
  )
  await setImmediate()

  // then: UI notice and degraded warning fired exactly once for sess-ignored
  expect(uiNotices).toHaveLength(1)
  expect(uiNotices[0]?.type).toBe("warning")
  expect(uiNotices[0]?.message).toContain("Atomic recording degraded")
  expect(loggerWarnings.filter((w) => w.message.includes("Atomic recording degraded"))).toHaveLength(1)

  // when: a second session encounters thrown recording errors on two turns
  mode = "throw"
  await pi.dispatch("session_start", { type: "session_start" }, makeCtx("sess-throw"))
  await pi.dispatch("before_agent_start", { trigger: "prompt", prompt: "turn 1" }, makeCtx("sess-throw"))
  await pi.dispatch(
    "message_start",
    { message: { role: "assistant" } },
    makeCtx("sess-throw", [{ type: "message", id: "u1", message: { role: "user" } }]),
  )
  await pi.dispatch("before_agent_start", { trigger: "prompt", prompt: "turn 2" }, makeCtx("sess-throw"))
  await pi.dispatch(
    "message_start",
    { message: { role: "assistant" } },
    makeCtx("sess-throw", [
      { type: "message", id: "u1", message: { role: "user" } },
      { type: "message", id: "u2", message: { role: "user" } },
    ]),
  )
  await setImmediate()

  // then: UI notice fired once for sess-throw (2 total across 2 sessions)
  expect(uiNotices).toHaveLength(2)
  expect(loggerWarnings.filter((w) => w.message.includes("Atomic recording degraded"))).toHaveLength(2)
})
