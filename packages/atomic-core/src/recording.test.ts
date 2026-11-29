import { expect, test } from "bun:test"

import { createReplaySpawn, exited, readFixture } from "./__fixtures__/replay-spawn"
import { createAtomicClient } from "./client"
import { AtomicAgentStatusSchema } from "./contracts"
import { createLocalRecordingPort } from "./recording-local"
import { AtomicError } from "./errors"
import { createAtomicRecordingCoordinator, type AtomicRecordingLock } from "./recording"
import type { AtomicSpawnOutcome, AtomicSpawnRequest } from "./process"
import { type AtomicRecordingSession, resolveAtomicRecordingOwner } from "./recording-session"

const session = {
  sessionId: "session",
  generation: 1,
  agent: "opencode",
  cwd: "/checkout/subdir",
  checkout: "/checkout",
  repository: "/checkout",
  owner: "omo",
  timeoutMs: 1000,
} satisfies AtomicRecordingSession
const base = { agent: "opencode", payload: { session_id: session.sessionId }, turnId: "turn-a" } as const

function setup(
  acquireLock: AtomicRecordingLock = async () => () => {},
  respond: (request: AtomicSpawnRequest) => AtomicSpawnOutcome = () => exited(""),
  onWarn?: () => void,
) {
  const replay = createReplaySpawn(respond)
  const client = createAtomicClient({
    executable: "atomic",
    environment: {},
    version: { major: 0, minor: 22, patch: 1, text: "0.22.1" },
    spawn: replay.spawn,
  })
  const invalidations: string[] = []
  const warnings: unknown[] = []
  const stopsRecorded: string[] = []
  const coordinator = createAtomicRecordingCoordinator({
    client,
    acquireLock,
    invalidateContext: (repository) => invalidations.push(repository),
    warn: ({ error }) => {
      warnings.push(error)
      onWarn?.()
    },
    onStopRecorded: (recorded) => stopsRecorded.push(recorded.sessionId),
  })
  return { coordinator, requests: replay.requests, invalidations, warnings, stopsRecorded }
}

test.each([
  ["none", "omo", "omo", "unavailable"],
  ["one", "external", "conflict", "external"],
  ["ambiguous", "unavailable", "conflict", "unavailable"],
] as const)(
  "classifies %s active recorders according to each explicit preference",
  (inventory, auto, omo, external) => {
    // given the effective registration inventory, when each preference is resolved
    const owners = (["auto", "omo", "external"] as const).map((mode) => resolveAtomicRecordingOwner(mode, inventory))
    // then
    expect(owners).toEqual([auto, omo, external])
  },
)

test("deduplicates native dispatch and keeps out-of-order results incomplete", async () => {
  // given
  const { coordinator, requests, invalidations, stopsRecorded } = setup()
  coordinator.open(session)
  // when
  coordinator.enqueue(session, { ...base, verb: "session-start" })
  coordinator.enqueue(session, { ...base, verb: "session-start" })
  coordinator.enqueue(session, { ...base, verb: "user-prompt" })
  coordinator.enqueue(session, { ...base, verb: "stop", synthetic: true })
  const orphan = coordinator.enqueue(session, { ...base, verb: "after-tool", toolCallId: "orphan" })
  coordinator.enqueue(session, { ...base, verb: "before-tool", toolCallId: "orphan" })
  coordinator.enqueue(session, { ...base, verb: "after-tool", toolCallId: "orphan" })
  coordinator.enqueue(session, { ...base, verb: "before-tool", toolCallId: "internal", internal: true })
  const missing = coordinator.enqueue(session, { ...base, verb: "before-tool" })
  coordinator.enqueue(session, { ...base, verb: "stop" })
  coordinator.enqueue(session, { ...base, verb: "stop" })
  const remaining = await coordinator.drain()
  // then: the pinned protocol sees the result but not an invented call or a second stop
  expect([orphan, missing]).toEqual(["incomplete", "degraded"])
  expect(coordinator.correlation(session)).toBe("degraded")
  expect(requests.map(({ args }) => args[3])).toEqual(["session-start", "user-prompt", "after-tool", "stop"])
  expect(invalidations).toEqual([session.repository])
  expect(stopsRecorded).toEqual([session.sessionId])
  expect(remaining).toEqual([])
})

test("splits a parent harness turn before a child without losing the following parent edit", async () => {
  // given
  const { coordinator, requests } = setup()
  coordinator.open(session)
  coordinator.enqueue(session, { ...base, verb: "session-start" })
  coordinator.enqueue(session, { ...base, verb: "user-prompt" })
  // when
  expect(await coordinator.settleParent(session)).toBe(true)
  coordinator.enqueue(session, { ...base, verb: "before-tool", toolCallId: "second" })
  coordinator.enqueue(session, { ...base, verb: "stop" })
  await coordinator.drain()
  // then
  expect(requests.map(({ args }) => args[3])).toEqual([
    "session-start",
    "user-prompt",
    "stop",
    "user-prompt",
    "before-tool",
    "stop",
  ])
})

test("ignores late results from retired generations without reactivating them", async () => {
  // given
  const { coordinator, requests } = setup()
  const next = { ...session, generation: 2 }
  coordinator.open(session)
  coordinator.enqueue(session, { ...base, verb: "session-start" })
  coordinator.enqueue(session, { ...base, verb: "user-prompt" })
  coordinator.enqueue(session, { ...base, verb: "session-end" })
  // when
  coordinator.open(next)
  coordinator.enqueue(next, { ...base, verb: "session-start" })
  coordinator.enqueue(next, { ...base, verb: "user-prompt" })
  const reopened = coordinator.open(session)
  coordinator.enqueue(session, { ...base, verb: "after-tool", toolCallId: "late" })
  coordinator.enqueue(next, { ...base, verb: "stop" })
  await coordinator.drain()
  // then
  expect(reopened).toBe(false)
  expect(requests.map(({ args }) => args[3])).toEqual([
    "session-start",
    "user-prompt",
    "session-end",
    "session-start",
    "user-prompt",
    "stop",
  ])
})

test("external ownership makes no lock acquisitions or recording spawns", async () => {
  // given
  let locks = 0
  const { coordinator, requests } = setup(async () => {
    locks += 1
    return () => {}
  })
  coordinator.open({ ...session, owner: "external" })
  // when
  coordinator.enqueue(session, { ...base, verb: "session-start" })
  coordinator.enqueue(session, { ...base, verb: "user-prompt" })
  coordinator.enqueue(session, { ...base, verb: "stop" })
  await coordinator.drain()
  // then
  expect([locks, requests.length]).toEqual([0, 0])
})

const lockTimeout = () => new AtomicError("lock_timeout", { operation: "recording lock", sideEffectsPossible: false })

test("lock retries stay inside the event budget and preserve the head before 100 turns", async () => {
  // given
  const acquisitions: { checkout: string; timeoutMs: number }[] = []
  const { coordinator, requests } = setup(async ({ checkout, timeoutMs }) => {
    acquisitions.push({ checkout, timeoutMs })
    if (acquisitions.length === 1) throw lockTimeout()
    return () => {}
  })
  coordinator.open(session)
  // when
  coordinator.enqueue(session, { ...base, verb: "session-start" })
  const turns = Array.from({ length: 100 }, (_, index) => `turn-${index}`)
  for (const turnId of turns) {
    const payload = { ...base.payload, turnId }
    coordinator.enqueue(session, { ...base, turnId, payload, verb: "user-prompt" })
    coordinator.enqueue(session, { ...base, turnId, payload, verb: "stop" })
  }
  await coordinator.drain()
  // then
  expect(acquisitions.length).toBe(202)
  expect(
    acquisitions.every(({ checkout, timeoutMs }) => checkout === session.checkout && timeoutMs <= session.timeoutMs),
  ).toBe(true)
  expect(requests.map(({ args, stdin }) => [args[3], JSON.parse(stdin ?? "{}").turnId])).toEqual([
    ["session-start", undefined],
    ...turns.flatMap((turnId) => [
      ["user-prompt", turnId],
      ["stop", turnId],
    ]),
  ])
})

test("a bounded drain hands off queued work while a checkout stays locked", async () => {
  // given
  const { coordinator, requests } = setup(async () => {
    throw lockTimeout()
  })
  coordinator.open(session)
  // when
  coordinator.enqueue(session, { ...base, verb: "session-start" })
  const remaining = await coordinator.drain(10)
  // then
  expect(remaining.map(({ event, state }) => [event.verb, state])).toEqual([["session-start", "queued"]])
  expect(requests).toHaveLength(0)
})

test("exhausted lock contention reports lock_timeout without dropping the head", async () => {
  // given
  const { coordinator, requests, warnings } = setup(async () => {
    throw lockTimeout()
  })
  const limited = { ...session, timeoutMs: 40 }
  coordinator.open(limited)

  // when
  coordinator.enqueue(limited, { ...base, verb: "session-start" })
  const flushed = await coordinator.flush(limited)
  const pending = await coordinator.drain()

  // then
  expect(flushed).toBe(false)
  expect(warnings).toEqual([expect.objectContaining({ code: "lock_timeout" })])
  expect(requests).toEqual([])
  expect(pending.map(({ event, state }) => [event.verb, state])).toEqual([["session-start", "queued"]])
})

test("a lane halted by exhausted lock contention resumes once the lock frees", async () => {
  // given
  let contended = true
  const { coordinator, requests } = setup(async () => {
    if (contended) throw lockTimeout()
    return () => {}
  })
  const limited = { ...session, timeoutMs: 40 }
  coordinator.open(limited)
  coordinator.enqueue(limited, { ...base, verb: "session-start" })
  const halted = await coordinator.flush(limited)

  // when
  contended = false
  coordinator.enqueue(limited, { ...base, verb: "user-prompt" })
  const resumed = await coordinator.flush(limited)

  // then
  expect([halted, resumed]).toEqual([false, true])
  expect(requests).toHaveLength(2)
})

test("an uncertain dispatch leaves the failed head and its followers pending in order", async () => {
  // given
  const { coordinator, requests, warnings, invalidations } = setup(undefined, () => exited("", 4, "hook failed"))
  coordinator.open(session)
  // when
  coordinator.enqueue(session, { ...base, verb: "session-start" })
  coordinator.enqueue(session, { ...base, verb: "user-prompt" })
  coordinator.enqueue(session, { ...base, verb: "stop" })
  const pending = await coordinator.drain()
  // then
  expect(coordinator.failure(session.repository, session.sessionId)?.error).toMatchObject({ code: "command_failed" })
  expect(warnings).toHaveLength(1)
  expect(invalidations).toEqual([])
  expect(requests.map(({ args }) => args[3])).toEqual(["session-start"])
  expect(pending.map(({ event, state }) => [event.verb, state])).toEqual([
    ["session-start", "in_flight"],
    ["user-prompt", "queued"],
    ["stop", "queued"],
  ])
})

test("the successful retry clears a safe failure for the affected session", async () => {
  // given
  const failed = Promise.withResolvers<void>()
  let attempts = 0
  const { coordinator } = setup(
    async () => {
      if (++attempts === 1)
        throw new AtomicError("spawn_failed", { operation: "test dispatch", sideEffectsPossible: false })
      return () => {}
    },
    ({ args }) => (args[1] === "status" ? exited(readFixture("agent-status-session-json.txt")) : exited("")),
    failed.resolve,
  )
  coordinator.open(session)

  // when
  coordinator.enqueue(session, { ...base, verb: "session-start" })
  await failed.promise
  const duringFailure = await coordinator.isHealthy(session)
  await coordinator.flush(session)

  // then
  expect([duringFailure, await coordinator.isHealthy(session), attempts]).toEqual([false, true, 2])
})

test("native hook failures affect the matching session until the verb reports success", async () => {
  // given
  const source = AtomicAgentStatusSchema.parse(JSON.parse(readFixture("agent-status-session-json.txt")))
  const observed = source.hook_sessions?.[0]
  if (observed === undefined) throw new Error("Missing native hook session fixture")
  let outcome = "error"
  const affected = { ...session, agent: "codex", sessionId: observed.session_id } as const
  const { coordinator } = setup(undefined, () =>
    exited(
      JSON.stringify({
        ...source,
        hook_sessions: [{ ...observed, health: { ...observed.health, verbs: { stop: { outcome } } } }],
      }),
    ),
  )

  // when
  const failing = await coordinator.isHealthy(affected)
  const neighbor = await coordinator.isHealthy({ ...affected, sessionId: "neighbor" })
  outcome = "ok"

  // then
  expect([failing, neighbor, await coordinator.isHealthy(affected)]).toEqual([false, true, true])
})

test("given a duplicated event when its journal append is pending then the hook starts once and only after the durable claim", async () => {
  const append = Promise.withResolvers<void>(),
    claim = Promise.withResolvers<void>(),
    received = Promise.withResolvers<void>(),
    claimed = Promise.withResolvers<void>()
  const seen: string[] = []
  const engine = createAtomicRecordingCoordinator({
    client: {
      async dispatchHook(call) {
        seen.push(call.verb)
        call.onSpawn?.(99)
      },
    },
    async acquireLock() {
      return () => {}
    },
    warn: () => {},
    invalidateContext: () => {},
    transitions: {
      async queued() {
        received.resolve()
        await append.promise
      },
      async inFlight() {
        claimed.resolve()
        await claim.promise
      },
      spawned: (_, pid) => seen.push(String(pid)),
      async acknowledged() {
        seen.push("ack")
      },
      async uncertain() {},
      async requeued() {},
    },
  })
  const event = { ...base, verb: "session-start" } as const
  const a = engine.record(session, event, "same"),
    b = engine.record(session, event, "same")
  await received.promise
  expect(seen).toEqual([])
  append.resolve()
  expect(await Promise.all([a, b])).toEqual(["queued", "queued"])
  await claimed.promise
  expect(seen).toEqual([])
  claim.resolve()
  expect(await engine.flushReceipt(session, 1000)).toMatchObject({
    pending: 0,
    blocked: false,
    started: true,
    ackedVerbs: ["session-start"],
  })
  expect(seen).toEqual(["session-start", "99", "ack"])
})

test("given local admission still pending when closed then already submitted hooks retain FIFO and later admission is refused", async () => {
  const verbs: string[] = []
  const port = createLocalRecordingPort({
    client: {
      async dispatchHook(c) {
        verbs.push(c.verb)
      },
    },
    repository: session.repository,
    acquireLock: async () => () => {},
    invalidateContext: () => {},
    warn: () => {},
  })
  const start = port.record(session, { ...base, verb: "session-start" })
  const prompt = port.record(session, { ...base, verb: "user-prompt" })
  await port.close({ timeoutMs: 1000 })
  expect(await Promise.all([start, prompt])).toEqual(["queued", "queued"])
  expect(verbs).toEqual(["session-start", "user-prompt"])
  expect(await port.record(session, { ...base, verb: "stop" })).toBe("ignored")
})
