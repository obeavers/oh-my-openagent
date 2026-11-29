import { describe, expect, jest, onTestFinished, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setImmediate } from "node:timers/promises"
import {
  createAtomicClient,
  createLocalRecordingPort,
  openAtomicRecordingJournal,
  type AtomicSpawnOutcome,
} from "@oh-my-opencode/atomic-core"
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
  { kind: "process quit", reason: "quit", closed: false, budget: 250 },
] as const)("Atomic $kind applies its own drain budget", async ({ reason, closed, budget }) => {
  const cwd = mkdtempSync(join(tmpdir(), "atomic-drain-test-"))
  onTestFinished(() => rmSync(cwd, { recursive: true, force: true }))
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
    shutdown = pi
      .dispatch("session_shutdown", { type: "session_shutdown", reason, ...(closed ? { closed } : {}) }, surface)
      .then(() => recorder.finish())
    jest.advanceTimersByTime(budget - 1)
    expect(signal.aborted).toBe(false)
    jest.advanceTimersByTime(1)

    // then the expired window preserves both durable states without dispatching past the head
    expect(signal.aborted).toBe(true)
    await shutdown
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

test("registerPiRecording runs beforeClose before close on session_shutdown", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "atomic-before-close-"))
  onTestFinished(() => rmSync(cwd, { recursive: true, force: true }))
  const pi = new FakeExtensionAPI()
  pi.cwd = cwd
  const order: string[] = []
  const recorder = registerPiRecording(pi, {
    port: {
      record: async () => {},
      flush: async () => ({
        started: true,
        pending: 0,
        failure: false,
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
  expect(order).toEqual(["beforeClose", "close"])
})
