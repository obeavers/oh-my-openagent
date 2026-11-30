import { test, expect } from "bun:test"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { AtomicError, createAtomicClient } from "@oh-my-opencode/atomic-core"
import { brokerPaths } from "../protocol/broker-paths"
import { createCheckoutGate } from "./checkout-gate"
import { openJournal } from "./journal"
import { createRecordingHost } from "./recording-host"
import { reconcile } from "./reconciler"
const fixture = (name: string) =>
  JSON.parse(readFileSync(join(import.meta.dirname, "../__fixtures__", `lifecycle-${name}.json`), "utf8"))
for (const scenario of ["completed", "ledger", "foreign", "manual", "parked", "abandon"])
  test(`given ${scenario} evidence when recovering a stop then only a proven, owned turn may be mutated`, async () => {
    const root = mkdtempSync(join(tmpdir(), "decision-")),
      managed = !["ledger", "parked", "manual"].includes(scenario),
      life = fixture(scenario === "completed" ? "replayed" : "killed")
    const run = life.lifecycles[0]
    if (scenario === "foreign") run.owner_agent = "other"
    const session = {
      agent: "opencode",
      owner: "omo",
      sessionId: run.owner_session_id,
      repository: root,
      cwd: root,
      checkout: root,
      generation: 1,
      lifecycleRunId: managed ? run.run_id : undefined,
      timeoutMs: 5000,
    } as const
    const output: string[] = []
    const client = createAtomicClient({
      executable: "atomic",
      version: { text: "0.22.1", major: 0, minor: 22, patch: 1 },
      transport: {
        kind: "cli",
        async execute(c) {
          output.push(c.operation)
          if (c.operation === "agent status")
            return JSON.stringify({ agents: [], sessions: [], totals: { sessions: 0, turns: 0, files_touched: 0 } })
          if (c.operation === "agent lifecycle status") return JSON.stringify(life)
          if (c.operation === "session show" && scenario === "ledger")
            return JSON.stringify([{ session_id: session.sessionId, turn_count: 1 }, []])
          if (c.operation === "agent lifecycle abandon") return "{}"
          throw new AtomicError("command_failed", { operation: c.operation, sideEffectsPossible: c.mutation })
        },
      },
    })
    try {
      const j = await openJournal(join(root, "wal"), { nonce: "a", pid: process.pid, startedAt: "now" }, () => {})
      for (const [id, turnId] of [
        ["stop", "a"],
        ["tail", "a"],
        ["next", "b"],
      ])
        await j.transitions.queued({
          session,
          eventId: id,
          admission: "queued",
          event: {
            agent: "opencode",
            verb: id === "stop" ? "stop" : "after-tool",
            payload: { session_id: session.sessionId, turn_number: 1 },
            turnId,
          },
        })
      await j.append({ kind: "in_flight", id: "stop", attempt: ["abandon", "parked"].includes(scenario) ? 3 : 1 })
      await j.append({ kind: "spawned", id: "stop", pid: 2000000000, startIdentity: null })
      if (scenario === "manual") await j.transitions.uncertain("stop", "operation_indeterminate")
      const head = j.state.live.get("stop")
      if (!head) throw new Error("Expected journal head")
      const deps = { client, journal: j, acquire: async () => () => {}, diagnostic: () => {} }
      await reconcile(head, deps)
      switch (scenario) {
        case "manual":
          expect(output).toEqual([])
          expect(head.state).toBe("in_flight")
          break
        case "completed":
        case "ledger":
          expect(j.state.live.has("stop")).toBe(false)
          expect(output).not.toContain("agent hooks opencode stop")
          break
        case "foreign":
          expect(head.state).toBe("parked")
          expect(output).not.toContain("agent lifecycle resume")
          expect(output).not.toContain("agent lifecycle abandon")
          break
        case "abandon":
          expect([...j.state.live.keys()]).toEqual(["next"])
          expect(j.counts().abandoned).toBe(2)
          break
        case "parked":
          expect(head.state).toBe("parked")
          await reconcile(head, deps, true)
          expect(j.counts().abandoned).toBe(1)
          expect(output).not.toContain("agent lifecycle abandon")
          break
      }
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
test("given lifecycleAbandon failing with AtomicError during recovery when reconciling then the entry parks instead of crashing", async () => {
  // given
  const root = mkdtempSync(join(tmpdir(), "decision-abandon-fail-"))
  const life = fixture("killed")
  const run = life.lifecycles[0]
  const session = {
    agent: "opencode",
    owner: "omo",
    sessionId: run.owner_session_id,
    repository: root,
    cwd: root,
    checkout: root,
    generation: 1,
    lifecycleRunId: run.run_id,
    timeoutMs: 5000,
  } as const
  const client = createAtomicClient({
    executable: "atomic",
    version: { text: "0.22.1", major: 0, minor: 22, patch: 1 },
    transport: {
      kind: "cli",
      async execute(c) {
        if (c.operation === "agent status")
          return JSON.stringify({ agents: [], sessions: [], totals: { sessions: 0, turns: 0, files_touched: 0 } })
        if (c.operation === "agent lifecycle status") return JSON.stringify(life)
        throw new AtomicError("command_failed", { operation: c.operation, sideEffectsPossible: c.mutation })
      },
    },
  })
  try {
    const j = await openJournal(join(root, "wal"), { nonce: "a", pid: process.pid, startedAt: "now" }, () => {})
    await j.transitions.queued({
      session,
      eventId: "stop",
      admission: "queued",
      event: {
        agent: "opencode",
        verb: "stop",
        payload: { session_id: session.sessionId, turn_number: 1 },
        turnId: "a",
      },
    })
    await j.append({ kind: "in_flight", id: "stop", attempt: 3 })
    await j.append({ kind: "spawned", id: "stop", pid: 2000000000, startIdentity: null })
    const head = j.state.live.get("stop")
    if (!head) throw new Error("Expected journal head")
    // when
    await reconcile(head, { client, journal: j, acquire: async () => () => {}, diagnostic: () => {} })
    // then
    expect(j.state.live.get("stop")?.state).toBe("parked")
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
test("given a recording host with active recovery when closing then close awaits recovery completion", async () => {
  // given
  const root = realpathSync(mkdtempSync(join(tmpdir(), "host-recover-close-")))
  const home = join(root, "h")
  const repo = join(root, "r")
  mkdirSync(home)
  mkdirSync(join(repo, ".atomic"), { recursive: true })
  const env = { HOME: home, OMO_ATOMIC_BROKER_DIR: join(root, "b") }
  const paths = await brokerPaths({ repository: repo, environment: env })
  mkdirSync(paths.dir, { recursive: true })
  const recoveryStarted = Promise.withResolvers<void>()
  const releaseRecovery = Promise.withResolvers<void>()
  let recoveryFinished = false
  const client = createAtomicClient({
    executable: "atomic",
    version: { text: "0.22.1", major: 0, minor: 22, patch: 1 },
    transport: {
      kind: "cli",
      async execute(c) {
        if (c.operation === "agent status") {
          recoveryStarted.resolve()
          await releaseRecovery.promise
          recoveryFinished = true
          return JSON.stringify({ agents: [], sessions: [], totals: { sessions: 0, turns: 0, files_touched: 0 } })
        }
        if (c.operation === "session show") return JSON.stringify([])
        return JSON.stringify({})
      },
    },
  })
  try {
    const j = await openJournal(paths.journal, { nonce: "a", pid: process.pid, startedAt: "now" }, () => {})
    const session = {
      agent: "opencode",
      owner: "omo",
      sessionId: "sess-close",
      repository: repo,
      cwd: repo,
      checkout: repo,
      generation: 1,
      timeoutMs: 5000,
    } as const
    await j.transitions.queued({
      session,
      eventId: "ev-1",
      admission: "queued",
      event: {
        agent: "opencode",
        verb: "stop",
        payload: { session_id: session.sessionId, turn_number: 1 },
        turnId: "t1",
      },
    })
    await j.append({ kind: "in_flight", id: "ev-1", attempt: 1 })
    await j.append({ kind: "spawned", id: "ev-1", pid: 2000000000, startIdentity: null })
    const host = await createRecordingHost(paths, client, j, createCheckoutGate(), () => {}, env)
    await recoveryStarted.promise
    // when
    let closeDone = false
    const closing = host.close().then(() => {
      closeDone = true
    })
    await Promise.resolve()
    expect(closeDone).toBe(false)
    releaseRecovery.resolve()
    await closing
    // then
    expect(recoveryFinished).toBe(true)
    expect(closeDone).toBe(true)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
