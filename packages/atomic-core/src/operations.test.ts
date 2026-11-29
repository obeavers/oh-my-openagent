import { expect, test } from "bun:test"

import { createReplaySpawn, exited, readFixture } from "./__fixtures__/replay-spawn"
import { createAtomicClient } from "./client"
import { createAtomicContextService } from "./context"
import { atomicOperationMutates } from "./operation-input"
import { createIntentKickoff } from "./intent-kickoff"
import { createAtomicOperations } from "./operations"
import type { AtomicSpawnRequest } from "./process"

const scope = { cwd: "/checkout", repository: "/checkout", view: "dev", needsReindex: false }
const intentId = "FIXT::fixture-author::1"
const memoryId = "01m8ftn3zh35e1evsx9qj5jkzm"

function setup(respond: (request: AtomicSpawnRequest) => ReturnType<typeof exited>, assignedIntentId?: string) {
  const replay = createReplaySpawn(respond)
  const client = createAtomicClient({
    executable: "atomic",
    environment: {},
    version: { major: 0, minor: 22, patch: 1, text: "0.22.1" },
    spawn: replay.spawn,
  })
  const context = createAtomicContextService({
    client,
    policy: { enabled: true, limit: 5, budget_chars: 8000, timeout_ms: 1000, cache_ttl_ms: 10_000 },
    warn: () => {},
  })
  const operations = createAtomicOperations({ client, context, sessionId: "session", assignedIntentId })
  return {
    client,
    operations,
    ...operations,
    requests: replay.requests,
    retrieve: () => context.inject({ scope, sessionId: "session" }),
    execute: (tool: string, input: unknown) => operations.execute({ tool, input, scope }),
  }
}

test.each([undefined, intentId])(
  "#given an active session assigned %s #when two trackers start across a stale turn #then one intent is bound once",
  async (assigned) => {
    let reads = 0
    const { client, operations, requests } = setup(({ args }) => {
      if (args[0] === "session")
        return exited(JSON.stringify([{ session_id: "session", status: "active", turn_count: reads++ }, []]))
      if (args[1] === "new") return exited(readFixture("intent-new.txt"))
      if (args[1] === "list") return exited(readFixture("intent-list-json.txt").replace("backlog", "in_progress"))
      if (args[1] === "update" && args.includes("--turn=1"))
        return exited("", 128, "stale intent binding: active turn is 2")
      if (args[1] === "update" && args.includes("--turn=2")) return exited("")
      return exited("", 4, "unexpected operation")
    }, assigned)
    const saved: string[] = []
    const kickoff = createIntentKickoff(client, () => {})
    const declare = () =>
      kickoff.start("session", "Deliver fixture", async () => ({
        operations,
        scope,
        save: (id) => {
          saved.push(id)
        },
      }))
    // when
    const linked = await Promise.all([declare(), declare()])
    // then
    expect(linked).toEqual([intentId, intentId])
    expect(saved).toEqual([intentId])
    expect(requests.filter((r) => r.args[1] === "new")).toHaveLength(assigned ? 0 : 1)
    expect(requests.filter((r) => r.args[1] === "update")).toHaveLength(2)
  },
)

test("#given persistent stale rejection #when a session declares more work #then kickoff warns once without repeating mutations", async () => {
  const { client, operations, requests } = setup(
    ({ args }) =>
      args[0] === "session"
        ? exited(JSON.stringify([{ session_id: "session", status: "active", turn_count: 0 }, []]))
        : exited("", 128, "stale intent binding: active turn is 2"),
    intentId,
  )
  const warnings: string[] = []
  const kickoff = createIntentKickoff(client, (_id, code) => warnings.push(code))
  const declare = () => kickoff.start("session", "Fixture", async () => ({ operations, scope, save: () => {} }))
  // when
  expect(await declare()).toBeUndefined()
  expect(await declare()).toBeUndefined()
  // then
  expect(warnings).toEqual(["command_failed"])
  expect(requests.filter((r) => r.args[1] === "update")).toHaveLength(2)
})

test("refuses an implicit second primary intent", async () => {
  // given
  const { execute, requests } = setup(() => exited("unexpected spawn"), intentId)
  // when / then
  await expect(execute("atomic_intent", { operation: "new", title: "Duplicate" })).rejects.toMatchObject({
    code: "ownership_mismatch",
    sideEffectsPossible: false,
  })
  expect(requests).toHaveLength(0)
})

test.each(["review", "remediation"] as const)(
  "authors a %s intent without replacing the primary assignment",
  async (kind) => {
    // given
    const primary = "FIXT::fixture-author::7"
    const { execute, assignedIntent, requests } = setup(({ args }) => {
      if (args[1] === "new" && args.includes(`--kind=${kind}`)) return exited(readFixture("intent-new.txt"))
      if (args[1] === "list") return exited(readFixture("intent-list-json.txt").replace('"feature"', `"${kind}"`))
      return exited(readFixture("vault-candidates-json.txt"))
    }, primary)
    // when
    const result = await execute("atomic_intent", { operation: "new", title: "Fixture intent", kind })
    await execute("atomic_context", {})
    // then
    expect(result).toMatchObject({ id: intentId, kind })
    expect(assignedIntent()).toBe(primary)
    expect(requests.at(-1)?.args).toContain(`--intent=${primary}`)
  },
)

test("concurrent intent creation assigns exactly one intent and context reuses it", async () => {
  // given
  const { execute, assignedIntent, requests } = setup(({ args }) => {
    if (args[1] === "new") return exited(readFixture("intent-new.txt"))
    if (args[1] === "list") return exited(readFixture("intent-list-json.txt"))
    return exited(readFixture("vault-candidates-json.txt"))
  })
  const create = { operation: "new", title: "Fixture intent" }
  // when
  const creations = await Promise.allSettled([execute("atomic_intent", create), execute("atomic_intent", create)])
  const context = await execute("atomic_context", {})
  // then
  expect(creations.map(({ status }) => status)).toEqual(["fulfilled", "rejected"])
  expect(assignedIntent()).toBe(intentId)
  expect(context).toMatchObject({ stale: false })
  expect(requests.filter(({ args }) => args[1] === "new")).toHaveLength(1)
  expect(requests.at(-1)?.args).toContain(`--intent=${intentId}`)
})

test("submitting a review allows pinned signature omissions and only advances after attestation and validation", async () => {
  // given a replay whose intent status changes only when the requested status reaches the CLI
  let attested = false
  let status = "backlog"
  const { execute, requests } = setup(({ args }) => {
    switch (args[1]) {
      case "sync":
        return exited("")
      case "validate":
        return exited(readFixture(attested ? "intent-validate-conforming.txt" : "intent-validate-nonconforming.txt"))
      case "attest":
        attested = true
        return exited(readFixture("intent-attest.txt"))
      case "update":
        status = args[2]?.split("=")[1] ?? status
        return exited("")
      case "list":
        return exited(readFixture("intent-list-json.txt").replace("backlog", status))
      default:
        return exited("unexpected operation", 4)
    }
  })
  // when
  const intent = await execute("atomic_intent", { operation: "submit_review", intent_id: intentId })
  // then
  expect(intent).toMatchObject({ id: intentId, status: "needs-review" })
  expect(requests.map(({ args }) => args[1])).toEqual(["sync", "validate", "attest", "validate", "update", "list"])
})

test("submitting a review stops before attestation on an unrelated violation", async () => {
  // given
  const { execute, requests } = setup(({ args }) =>
    args[1] === "sync"
      ? exited("")
      : exited("conforms: no (1 violation(s))\n  ✗ [IntentShape] target (title): missing title\n"),
  )
  // when / then
  await expect(execute("atomic_intent", { operation: "submit_review", intent_id: intentId })).rejects.toMatchObject({
    code: "review_blocked",
  })
  expect(requests.map(({ args }) => args[1])).toEqual(["sync", "validate"])
})

test("submitting a review refuses a report that omits one of its stated findings", async () => {
  // given
  const { execute, requests } = setup(({ args }) =>
    args[1] === "sync"
      ? exited("")
      : exited(readFixture("intent-validate-nonconforming.txt").replace("2 violation", "3 violation")),
  )
  // when / then
  await expect(execute("atomic_intent", { operation: "submit_review", intent_id: intentId })).rejects.toMatchObject({
    code: "invalid_response",
  })
  expect(requests.map(({ args }) => args[1])).toEqual(["sync", "validate"])
})

test("returns the created memory ID when its attestation fails and invalidates cached context", async () => {
  // given
  const { execute, retrieve, requests } = setup(({ args }) =>
    args[0] === "vault"
      ? exited(readFixture("vault-candidates-json.txt"))
      : args[1] === "new"
        ? exited(readFixture("memory-new-json.txt"))
        : exited("", 4, "attestation failed"),
  )
  await retrieve()
  // when
  const result = await execute("atomic_memory", { kind: "decision", text: "Use the verified repository." })
  await retrieve()
  // then
  expect(result).toMatchObject({
    kind: "partial",
    stage: "attest",
    memory: { id: memoryId },
    error: { code: "command_failed" },
  })
  expect(requests.map(({ args }) => args.slice(0, 2))).toEqual([
    ["vault", "context"],
    ["memory", "new"],
    ["memory", "attest"],
    ["vault", "context"],
  ])
})

test("validates the newly attested memory and sync refreshes a previously cached context", async () => {
  // given
  const { execute, retrieve, requests } = setup(({ args }) => {
    if (args[0] === "vault") return args[1] === "sync" ? exited("") : exited(readFixture("vault-candidates-json.txt"))
    return exited(readFixture(`memory-${args[1]}${args[1] === "new" ? "-json" : ""}.txt`))
  })
  await retrieve()
  // when
  await execute("atomic_sync", {})
  await retrieve()
  const result = await execute("atomic_memory", { kind: "decision", text: "Prefer isolated recording." })
  // then
  expect(result).toMatchObject({ kind: "created", memory: { id: memoryId } })
  expect(requests.map(({ args }) => args[1])).toEqual(["context", "sync", "context", "new", "attest", "validate"])
  expect(requests.at(-1)?.args.at(-1)).toBe(memoryId)
})

test("memory reads neither serialize behind mutations nor invalidate cached context", async () => {
  // given
  const { execute, retrieve, requests } = setup(({ args }) =>
    args[0] === "vault"
      ? exited(readFixture("vault-candidates-json.txt"))
      : args[1] === "list"
        ? exited(readFixture("memory-list-json.txt"))
        : args[1] === "show"
          ? exited(readFixture("memory-show-json.txt"))
          : exited(readFixture("memory-verify.txt")),
  )
  await retrieve()
  // when
  const listed = await execute("atomic_memory", { operation: "list" })
  const shown = await execute("atomic_memory", { operation: "show", memory_id: memoryId })
  const verified = await execute("atomic_memory", { operation: "verify", memory_id: memoryId })
  await retrieve()
  // then
  expect(listed).toEqual(JSON.parse(readFixture("memory-list-json.txt")))
  expect(shown).toMatchObject({ memoryKind: "constraint", status: "active" })
  expect(verified).toMatchObject({ id: memoryId })
  expect(requests.map(({ args }) => args.slice(0, 2))).toEqual([
    ["vault", "context"],
    ["memory", "list"],
    ["memory", "show"],
    ["memory", "verify"],
  ])
})

test("a matching revision still fails closed when the real CLI labels its content untrusted", async () => {
  // given
  const raw = readFixture("vault-show-revision-json.txt")
  const { execute, requests } = setup(({ args }) =>
    exited(args[1] === "summaries" ? readFixture("vault-goal-summaries-json.txt") : raw),
  )
  const path = "memory/01m8k0a8vat6qxmezhy8cc18wt.md"
  const revision = "2VQFDZGISD7ECWIT7JME3VCXB2JKK5RSTVPPHLJJH2EB3ITGTNMA"
  // when / then
  await expect(execute("atomic_context", { operation: "pull", path, revision })).rejects.toMatchObject({
    code: "untrusted_historical_data",
    sideEffectsPossible: false,
  })
  expect(requests[0]?.args).toEqual(["vault", "show", `--revision=${revision}`, "--json", "--", path])
  expect(await execute("atomic_context", { operation: "goal_summaries", goal: "fixture" })).toEqual({})
})

test.each([
  ["atomic_memory", { kind: "decision", text: "x" }, true],
  ["atomic_memory", { operation: "new", kind: "decision", text: "x" }, true],
  ["atomic_memory", { operation: "list" }, false],
  ["atomic_memory", { operation: "verify", memory_id: "m" }, false],
  ["atomic_intent", { operation: "show", intent_id: "i" }, false],
  ["atomic_intent", { operation: "attest", intent_id: "i" }, true],
  ["atomic_intent", { title: "no operation" }, true],
  ["atomic_sync", {}, true],
  ["atomic_vcs", { operation: "candidates" }, false],
  ["atomic_vcs", { operation: "view_split" }, false],
  ["atomic_op", { operation: "log" }, false],
  ["atomic_op", { operation: "show", op_id: "ABCD" }, false],
  ["atomic_op", { operation: "undo" }, true],
  ["atomic_op", { operation: "restore", op_id: "ABCD" }, true],
  ["atomic_op", {}, true],
  ["atomic_query", { operation: "callers", symbol: "createHooks" }, false],
  ["atomic_query", { operation: "neighbors", node_id: "urn:x", depth: 2 }, false],
  ["atomic_query", { operation: "plan" }, false],
  ["atomic_session", { operation: "show" }, false],
  ["atomic_session", { operation: "status" }, false],
  ["atomic_session", { operation: "attest_summary", pending: "parent" }, false],
] as const)("classifies %s %j as mutating=%s", (tool, input, mutates) => {
  expect(atomicOperationMutates(tool, input)).toBe(mutates)
})

test("#given a pending parent #when summarizing attestations #then Atomic receives the selected and parent views", async () => {
  // given
  const summary = "Pending work: dev → parent\n\nNo authored changes in this view yet."
  const { execute, requests } = setup(() => exited(`${summary}\n`))

  // when
  const result = await execute("atomic_session", { operation: "attest_summary", pending: "parent" })

  // then
  expect(result).toMatchObject({ summary, pending_work: "dev \u2192 parent" })
  expect(requests.map(({ args }) => args)).toEqual([
    ["agent", "attest", "--summary", "--no-color", "--view=dev", "--pending=parent"],
  ])
})

test.each([
  ["atomic_vcs", { operation: "record" }],
  ["atomic_vcs", { operation: "candidates", into: "--all" }],
  ["atomic_query", { operation: "code", query: "x", file_type: "--json" }],
  ["atomic_query", { operation: "search", query: "x", path_filter: "src" }],
  ["atomic_memory", { operation: "show" }],
  ["atomic_memory", { operation: "list", kind: "decision" }],
  ["atomic_vcs", { operation: "add" }],
  ["atomic_vcs", { operation: "status", limit: 1 }],
  ["atomic_vcs", { operation: "view_split", view: "--from" }],
  ["atomic_vcs", { operation: "view_split", limit: 21 }],
  ["atomic_op", { operation: "restore" }],
  ["atomic_op", { operation: "undo", op_id: "--json" }],
  ["atomic_op", { operation: "show", op_id: "abc" }],
  ["atomic_query", { operation: "entities", query: "needle", file_path: "source.ts" }],
  ["atomic_query", { operation: "callers", symbol: "createHooks", depth: 2 }],
  ["atomic_query", { operation: "plan", plan: { schema_version: 1, steps: [{ type: "kg_enrich" }] } }],
  ["atomic_sync", { cwd: "/different-checkout" }],
  ["atomic_context", { limit: 6 }],
] as const)("rejects invalid or conflicting %s arguments without spawning", async (tool, input) => {
  // given
  const { execute, requests } = setup(() => exited("unexpected spawn"))
  // when / then
  await expect(execute(tool, input)).rejects.toMatchObject({ code: "invalid_input" })
  expect(requests).toHaveLength(0)
})
