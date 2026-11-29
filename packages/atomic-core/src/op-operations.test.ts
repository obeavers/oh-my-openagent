import { describe, expect, test } from "bun:test"

import { createReplaySpawn, exited, readFixture } from "./__fixtures__/replay-spawn"
import { createAtomicClient } from "./client"
import { createAtomicContextService } from "./context"
import type { AtomicOpLog } from "./contracts"
import { createMemoryOpLedger } from "./op-ledger"
import { createAtomicOperations } from "./operations"
import type { AtomicSpawnOutcome, AtomicSpawnRequest } from "./process"

const OWNER = "ses_fixture_owner"
const scope = { cwd: "/tmp/atomic-fixture/repo", repository: "/tmp/atomic-fixture/repo", view: "sandy-voice-798d" }
const journal: AtomicOpLog = JSON.parse(readFixture("op-log-json.txt"))
const [recorded, beneath] = journal.entries
if (recorded === undefined || beneath === undefined) throw new Error("op log fixture needs two entries")
const inverse = JSON.parse(readFixture("op-undo-json.txt")).id as string
const FOREIGN = "F".repeat(52)
const foreignHead = {
  ...recorded,
  id: FOREIGN,
  parents: [recorded.id],
  actor: { kind: "system", name: "repository-record" },
}

type Route = (request: AtomicSpawnRequest) => AtomicSpawnOutcome | undefined

function setup(
  options: {
    readonly sessionId?: string
    readonly sandbox?: boolean
    readonly first?: Route
    readonly checkoutView?: string
  } = {},
) {
  let mutated = false
  const replay = createReplaySpawn((request) => {
    const overridden = options.first?.(request)
    if (overridden !== undefined) return overridden
    const [verb, sub] = request.args
    if (verb === "status") return exited(readFixture("status-json.txt"))
    if (verb === "session") {
      return request.args.at(-1) === OWNER
        ? exited(readFixture("op-session-show-json.txt"))
        : exited("", 1, "\u2717 atomic:NOT_FOUND: session not found\n")
    }
    if (verb !== "op") return exited("", 4, "unexpected command")
    if (sub === "log") return exited(readFixture(mutated ? "op-log-after-undo-json.txt" : "op-log-json.txt"))
    if (sub === "show") {
      return request.args.at(-1) === recorded.id
        ? exited(readFixture("op-show-json.txt"))
        : exited(
            JSON.stringify({ ...JSON.parse(readFixture("op-show-json.txt")), id: request.args.at(-1), evidence: [] }),
          )
    }
    mutated = true
    return exited(readFixture(sub === "undo" ? "op-undo-json.txt" : "op-restore-json.txt"))
  })
  const client = createAtomicClient({
    executable: "atomic",
    environment: {},
    version: { major: 0, minor: 22, patch: 1, text: "0.22.1" },
    spawn: replay.spawn,
  })
  const context = createAtomicContextService({
    client,
    policy: { enabled: false, limit: 5, budget_chars: 8000, timeout_ms: 1000, cache_ttl_ms: 0 },
    warn: () => {},
  })
  const ledger = createMemoryOpLedger()
  const operations = createAtomicOperations({
    client,
    context,
    sessionId: options.sessionId ?? OWNER,
    opLedger: ledger,
  })
  const mutations = () =>
    replay.requests.filter(({ args }) => args[0] === "op" && (args[1] === "undo" || args[1] === "restore"))
  return {
    ledger,
    mutations,
    requests: replay.requests,
    execute: (tool: string, input: unknown) =>
      operations.execute({
        tool,
        input,
        scope: { ...scope, view: options.checkoutView ?? scope.view, needsReindex: false },
        ownedSandbox: options.sandbox,
      }),
  }
}

const journalWith =
  (entries: AtomicOpLog["entries"]): Route =>
  (request) =>
    request.args[0] === "op" && request.args[1] === "log"
      ? exited(JSON.stringify({ ...journal, head_state: { state: "single", head: entries[0]?.id }, entries }))
      : undefined

describe("atomic_op", () => {
  test("#given the session recorded the head #when it undoes without an id #then the head is inverted and the tree projected onto the inverse", async () => {
    // given
    const { execute, mutations, ledger } = setup()

    // when
    const result = await execute("atomic_op", { operation: "undo" })

    // then
    expect(result).toMatchObject({ kind: "undone", target: { id: recorded.id, kind: "record" }, undo: inverse })
    expect(mutations().map(({ args }) => args)).toEqual([
      ["op", "undo", "--json", "--", recorded.id],
      ["op", "restore", "--json", "--", inverse],
    ])
    const after: AtomicOpLog = JSON.parse(readFixture("op-log-after-undo-json.txt"))
    expect(await ledger.read()).toEqual([inverse, after.entries[1]?.id, after.entries[0]?.id])
  })

  test("#given another actor's operation is the head #when the session undoes #then it refuses and names that operation", async () => {
    // given
    const { execute, mutations } = setup({ first: journalWith([foreignHead, ...journal.entries]) })

    // when
    const result = await execute("atomic_op", { operation: "undo" })

    // then
    expect(result).toMatchObject({
      kind: "refused",
      reason: "foreign_op_above",
      target: { id: recorded.id },
      foreign: { id: FOREIGN, actor: "repository-record" },
    })
    expect(mutations()).toHaveLength(0)
  })

  test.each(["undo", "restore"] as const)(
    "#given an operation another session recorded #when a session names it for %s #then it refuses as not owned",
    async (operation) => {
      // given
      const { execute, mutations } = setup({ sessionId: "ses_other" })

      // when
      const result = await execute("atomic_op", { operation, op_id: recorded.id })

      // then
      expect(result).toMatchObject({ kind: "refused", reason: "not_owned", foreign: { id: recorded.id } })
      expect(mutations()).toHaveLength(0)
    },
  )

  test("#given a session with no operation in the journal #when it undoes #then it refuses and names the head", async () => {
    // given
    const { execute, mutations } = setup({ sessionId: "ses_other" })

    // when
    const result = await execute("atomic_op", { operation: "undo" })

    // then
    expect(result).toMatchObject({ kind: "refused", reason: "no_session_op", foreign: { id: recorded.id } })
    expect(mutations()).toHaveLength(0)
  })

  test("#given a foreign operation above the session's own #when it restores its own #then it refuses instead of dropping the foreign change", async () => {
    // given
    const { execute, mutations } = setup({ first: journalWith([foreignHead, ...journal.entries]) })

    // when
    const result = await execute("atomic_op", { operation: "restore", op_id: recorded.id })

    // then
    expect(result).toMatchObject({ kind: "refused", reason: "foreign_op_above", foreign: { id: FOREIGN } })
    expect(mutations()).toHaveLength(0)
  })

  test("#given the session undid its change #when it restores that change #then its own undo operations above do not block it", async () => {
    // given
    const after: AtomicOpLog = JSON.parse(readFixture("op-log-after-undo-json.txt"))
    const redo = {
      ...JSON.parse(readFixture("op-restore-json.txt")),
      id: "R".repeat(52),
      parents: [after.entries[0]?.id],
    }
    const { execute, mutations } = setup({
      first: ({ args }) =>
        args[1] === "restore" && args.at(-1) === recorded.id ? exited(JSON.stringify(redo)) : undefined,
    })
    await execute("atomic_op", { operation: "undo" })

    // when
    const result = await execute("atomic_op", { operation: "restore", op_id: recorded.id })

    // then
    expect(result).toMatchObject({ kind: "restored", target: { id: recorded.id } })
    expect(mutations().at(-1)?.args).toEqual(["op", "restore", "--json", "--", recorded.id])
  })

  test("#given the session already undid its change #when it undoes again #then the materialize head is refused, not inverted", async () => {
    // given
    const { execute, mutations } = setup()
    await execute("atomic_op", { operation: "undo" })

    // when
    const result = await execute("atomic_op", { operation: "undo" })

    // then
    expect(result).toMatchObject({ kind: "refused", reason: "unsupported_kind", target: { kind: "materialize" } })
    expect(mutations()).toHaveLength(2)
  })

  test("#given unrecorded edits to tracked files #when the session undoes #then it refuses and lists the paths", async () => {
    // given
    const { execute, mutations } = setup({
      first: ({ args }) => (args[0] === "status" ? exited(readFixture("status-modified-json.txt")) : undefined),
    })

    // when
    const result = await execute("atomic_op", { operation: "undo" })

    // then
    const dirty = JSON.parse(readFixture("status-modified-json.txt")).entries.map(
      (entry: { path: string }) => entry.path,
    )
    expect(result).toMatchObject({ kind: "refused", reason: "dirty_working_copy", paths: dirty })
    expect(mutations()).toHaveLength(0)
  })

  test("#given a managed sandbox the session owns #when it undoes an unattributed head #then the sandbox journal counts as its own", async () => {
    // given
    const { execute, mutations } = setup({ sessionId: "ses_other", sandbox: true })

    // when
    const result = await execute("atomic_op", { operation: "undo" })

    // then
    expect(result).toMatchObject({ kind: "undone", target: { id: recorded.id } })
    expect(mutations()[0]?.args).toEqual(["op", "undo", "--json", "--", recorded.id])
  })

  test("#given a restore that landed on an unexpected parent #when the tree is projected #then the outcome is indeterminate", async () => {
    // given
    const raced = { ...JSON.parse(readFixture("op-restore-json.txt")), parents: [FOREIGN] }
    const { execute } = setup({
      first: ({ args }) => (args[0] === "op" && args[1] === "restore" ? exited(JSON.stringify(raced)) : undefined),
    })

    // when / then
    await expect(execute("atomic_op", { operation: "undo" })).rejects.toMatchObject({
      code: "operation_indeterminate",
      sideEffectsPossible: true,
    })
  })

  test.each([
    [
      "another operation became the head after the guard ran",
      "undo",
      "op-undo-not-head.stderr.txt",
      { operation: "undo" },
    ],
    [
      "an operation id Atomic does not know",
      "show",
      "op-show-not-found.stderr.txt",
      { operation: "show", op_id: "AAAAAAAAAAAA" },
    ],
  ] as const)(
    "#given %s #when Atomic exits 3 #then its own refusal surfaces as a command failure",
    async (_name, verb, fixture, input) => {
      // given
      const { execute } = setup({
        first: ({ args }) => (args[0] === "op" && args[1] === verb ? exited("", 3, readFixture(fixture)) : undefined),
      })

      // when / then
      await expect(execute("atomic_op", input)).rejects.toMatchObject({
        code: "command_failed",
        diagnostic: readFixture(fixture).trim(),
      })
    },
  )

  test("#given the journal #when it is read #then log and show return the pinned contract without mutating", async () => {
    // given
    const { execute, requests } = setup()

    // when
    const log = await execute("atomic_op", { operation: "log", limit: 3 })
    const shown = await execute("atomic_op", { operation: "show", op_id: recorded.id })

    // then
    expect(log).toMatchObject({ head_state: { state: "single", head: recorded.id } })
    expect(shown).toMatchObject({ id: recorded.id, kind: "record", evidence: [expect.any(String)] })
    expect(requests.map(({ args }) => args)).toEqual([
      ["op", "log", "--json", "--limit=3"],
      ["op", "show", "--json", "--", recorded.id],
    ])
  })
})

describe("atomic_vcs view_split", () => {
  test.each([
    ["the session's own view", undefined],
    ["a view another session left behind", "nested-session-view"],
  ] as const)(
    "#given the checkout sits on %s #when the stack is computed without a view #then the session's own three changes are stacked",
    async (_name, checkoutView) => {
      // given
      const changes: { hash: string }[] = JSON.parse(readFixture("op-view-log-json.txt"))
      const [third, second, first] = changes.map((change) => change.hash)
      const previews = new Map([
        [first, "view-split-cascade-1.txt"],
        [second, "view-split-cascade-2.txt"],
        [third, "view-split-cascade-3.txt"],
      ])
      const { execute, requests } = setup({
        checkoutView,
        first: ({ args }) => {
          if (args[0] === "view" && args[1] === "list") return exited(readFixture("op-view-list-json.txt"))
          if (args[0] === "log") return exited(readFixture("op-view-log-json.txt"))
          if (args[0] === "view" && args[1] === "split")
            return exited(readFixture(previews.get(args.at(-1) ?? "") ?? ""))
          return undefined
        },
      })

      // when
      const result = await execute("atomic_vcs", { operation: "view_split" })

      // then
      expect(result).toMatchObject({
        view: "sandy-voice-798d",
        parent: "dev",
        truncated: false,
        stack: [
          { position: 1, change: first, dependents: [second], depends_on: [] },
          { position: 2, change: second, dependents: [], depends_on: ["sandy-voice-798d-stack-1"] },
          { position: 3, change: third, dependents: [], depends_on: [] },
        ],
      })
      const splits = requests.filter(({ args }) => args[1] === "split")
      expect(splits.map(({ args }) => args)).toEqual(
        [first, second, third].map((hash, index) => [
          "view",
          "split",
          "--from=sandy-voice-798d",
          "--cascade",
          "--dry-run",
          "--",
          `sandy-voice-798d-stack-${index + 1}`,
          hash,
        ]),
      )
    },
  )

  test("#given an unknown view #when Atomic exits 3 #then the failure is a command failure, not a missing repository", async () => {
    // given
    const { execute } = setup({
      first: ({ args }) => {
        if (args[0] === "view" && args[1] === "list") return exited(readFixture("op-view-list-json.txt"))
        if (args[0] === "log") return exited("", 3, readFixture("view-split-not-found.stderr.txt"))
        return undefined
      },
    })

    // when / then
    await expect(execute("atomic_vcs", { operation: "view_split", view: "dev" })).rejects.toMatchObject({
      code: "command_failed",
    })
    await expect(execute("atomic_vcs", { operation: "view_split", view: "no-such-view" })).rejects.toMatchObject({
      code: "invalid_input",
    })
  })
})
