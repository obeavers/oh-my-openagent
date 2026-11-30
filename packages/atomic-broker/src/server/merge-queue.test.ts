import { beforeEach, afterEach, test, expect } from "bun:test"
import { readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import {
  AtomicError,
  createAtomicRecordingGuard,
  workspaceCommands,
  type AtomicClient,
} from "@oh-my-opencode/atomic-core"
import { workspaceFixture } from "../../../atomic-core/src/workspace-test-fixture"
import { createCheckoutGate } from "./checkout-gate"
import { createMergeQueue } from "./merge-queue"
import { openJournal, type Journal } from "./journal"
import { readJournal } from "./journal-replay"
let f: Awaited<ReturnType<typeof workspaceFixture>>,
  journal: Journal,
  guard: Awaited<ReturnType<typeof createAtomicRecordingGuard>>,
  wal: string
const owner = { nonce: "fixture", pid: process.pid, startedAt: "fixture" },
  runId = "test"
beforeEach(async () => {
  f = await workspaceFixture()
  guard = await createAtomicRecordingGuard({ home: f.home, repository: f.repository, client: f.client })
  wal = join(f.temp, "journal.ndjson")
  journal = await openJournal(wal, owner, () => {})
})
afterEach(async () => {
  await f.dispose()
})
const make = (expectedChildren?: number) =>
  f.service.createRun({ cwd: f.repository, sessionId: "lead", runId, workItem: f.intent, expectedChildren })
async function child(name: string, write = false, remediates?: string) {
  const { descriptor } = await f.service.prepare({
    cwd: f.repository,
    recorderSessionId: "lead",
    sessionId: name,
    executor: "pi",
    workItem: f.intent,
    runId,
    leaseSeconds: 60,
    remediates,
  })
  if (write) await f.writeChange(descriptor.workspace_id)
  await f.service.stop(descriptor.workspace_id, async () => {})
  return descriptor.workspace_id
}
const queue = (client: AtomicClient = f.client, slot = createCheckoutGate()) =>
  createMergeQueue({
    client,
    guard,
    journal,
    gate: createCheckoutGate(),
    slot,
    recovered: Promise.resolve(),
    invalidate: () => {},
  })
test("given concurrent receipts when the first insert holds the slot then FIFO is durable, no second consumer runs, and the lead finalizes once", async () => {
  // given
  await make(3)
  const first = await child("a")
  const ids = [first, await child("b"), await child("c")],
    entered = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>(),
    accepted = Promise.withResolvers<void>()
  let held = 0,
    max = 0,
    updates = 0
  const intent = {
    "@id": "urn:atomic:intent:" + "A".repeat(26),
    "@type": "Intent" as const,
    status: "in_progress",
    humanKey: f.intent,
    view: "dev",
    hasTask: [],
  }
  const append = journal.append
  const hostJournal = {
    ...journal,
    async append(line: Parameters<typeof append>[0]) {
      await append(line)
      if (line.kind === "merge" && line.item.workspace === ids[2] && line.item.phase === "queued") accepted.resolve()
      if (line.kind === "lead_update" && line.update.phase === "updated") updates++
    },
  }
  journal = hostJournal
  const q = queue({ ...f.client, intentShow: async () => intent }, async () => {
    max = Math.max(max, ++held)
    entered.resolve()
    await release.promise
    return () => {
      held--
    }
  })
  // when
  const results = Promise.all(ids.map((id) => q.enqueue(id)))
  await entered.promise
  await accepted.promise
  // then
  expect([...journal.state.merges.keys()]).toEqual(ids)
  expect(updates).toBe(0)
  release.resolve()
  expect((await results).map((d) => d.workspace_id)).toEqual(ids)
  await q.enqueue(first)
  await q.close()
  expect(max).toBe(1)
  expect(updates).toBe(1)
  const rows = (await readFile(wal, "utf8"))
    .trim()
    .split("\n")
    .map((s) => JSON.parse(s))
  expect(rows.filter((l) => l.item?.phase === "integrated").map((l) => l.item.workspace)).toEqual(ids)
  await journal.compact()
  expect((await readJournal(wal)).leadUpdates.get(runId)?.phase).toBe("updated")
})
test("given a missing predecessor projection when a child is retained then the original brief survives and its new receipt reenters at the tail", async () => {
  // given
  const view = await make()
  const a = await child("a", true),
    b = await child("b")
  const q = queue()
  await q.enqueue(a)
  const dir = f.branches.get(view)?.dir
  if (!dir) throw Error("missing run")
  const path = join(dir, "turn.txt"),
    original = await readFile(path)
  await writeFile(path, "wrong bytes")
  // when
  await expect(q.enqueue(b)).rejects.toMatchObject({ code: "promotion_conflict" })
  const retained = q.inspect(b)
  await journal.compact()
  // then
  expect(retained?.brief).toMatchObject({
    lead: "lead",
    remediates: b,
    conflict: { file: "turn.txt", predecessor: a, predecessorHashes: journal.state.merges.get(a)?.hashes },
  })
  expect((await readJournal(wal)).merges.get(b)?.phase).toBe("remediation")
  expect(f.insertCount()).toBe(1)
  await writeFile(path, original)
  const replacement = await child("repair", false, b)
  await q.enqueue(replacement)
  expect([...journal.state.merges.keys()]).toEqual([a, b, replacement])
  expect(q.inspect(replacement)?.item).toMatchObject({ logicalChild: b, attempt: 1, phase: "integrated" })
  await q.close()
})
test("given a kill after native insertion and before receipt when the WAL is reopened then the published hash is verified without reinsertion", async () => {
  // given
  const view = await make()
  const id = await child("writer", true),
    descriptor = guard.store.paths(id).file,
    runFile = join(guard.store.roots.sandboxes, view, "run.json"),
    run = await readFile(runFile)
  let cutoff: { wal: Buffer; descriptor: Buffer } | undefined
  const commands = f.client[workspaceCommands]
  const q = queue({
    ...f.client,
    [workspaceCommands]: {
      ...commands,
      async insertReviewed(call) {
        await commands.insertReviewed(call)
        cutoff = { wal: await readFile(wal), descriptor: await readFile(descriptor) }
      },
    },
  })
  await q.enqueue(id)
  await q.close()
  if (!cutoff) throw Error("insert never ran")
  // when: restore only the private journal and receipts to the instant of process death, not the native graph or files
  await writeFile(wal, cutoff.wal)
  await writeFile(descriptor, cutoff.descriptor)
  await writeFile(runFile, run)
  journal = await openJournal(wal, owner, () => {})
  expect(journal.state.merges.get(id)?.phase).toBe("integrating")
  const restarted = queue()
  await restarted.ready
  // then
  expect((await restarted.enqueue(id)).phase).toBe("integrated")
  expect(f.insertCount()).toBe(1)
  expect((await guard.store.load(id)).integrated_generation).toBe(journal.state.merges.get(id)?.generation)
  await restarted.close()
})
test("given a queued insert failure with no conflicts when draining then the promoting fence clears so sibling merges still proceed", async () => {
  await make()
  const failing = await child("failing", true),
    sibling = await child("sibling")
  const commands = f.client[workspaceCommands]
  const q = queue({
    ...f.client,
    [workspaceCommands]: {
      ...commands,
      async insertReviewed(call) {
        if (call.view === failing) {
          throw new AtomicError("command_failed", { operation: "insert reviewed", sideEffectsPossible: false })
        }
        return commands.insertReviewed(call)
      },
    },
  })
  await expect(q.enqueue(failing)).rejects.toMatchObject({ code: "operation_indeterminate" })
  expect((await guard.store.load(failing)).phase).toBe("indeterminate")
  await expect(guard.verifyNoInterruptedInsert()).resolves.toBeUndefined()
  expect((await q.enqueue(sibling)).phase).toBe("integrated")
  await q.close()
})
test("given a transient lock_timeout when draining then the queued merge stays retryable instead of becoming abandoned", async () => {
  await make()
  const id = await child("writer", true)
  const originalAcquire = guard.acquire
  let blocked = true
  guard = {
    ...guard,
    async acquire(request) {
      if (blocked) {
        blocked = false
        throw new AtomicError("lock_timeout", { operation: "merge lock", sideEffectsPossible: false, retryable: true })
      }
      return originalAcquire(request)
    },
  }
  const q = queue()
  await expect(q.enqueue(id)).rejects.toMatchObject({ code: "lock_timeout" })
  expect(journal.state.merges.get(id)?.phase).toBe("queued")
  expect((await q.enqueue(id)).phase).toBe("integrated")
  await q.close()
})
test("given a transient lock_timeout while updating the lead when finalizing then the lead update stays retryable instead of becoming blocked", async () => {
  // given
  await make(1)
  const id = await child("only")
  const intent = {
    "@id": "urn:atomic:intent:" + "B".repeat(26),
    "@type": "Intent" as const,
    status: "in_progress",
    humanKey: f.intent,
    view: "dev",
    hasTask: [],
  }
  let blocked = true
  const q = queue({
    ...f.client,
    async intentShow() {
      if (blocked) {
        blocked = false
        throw new AtomicError("lock_timeout", { operation: "intent show", sideEffectsPossible: false })
      }
      return intent
    },
  })
  // when
  expect((await q.enqueue(id)).phase).toBe("integrated")
  // then
  expect(journal.state.leadUpdates.get(runId)?.phase).toBe("updating")
  await q.enqueue(id)
  expect(journal.state.leadUpdates.get(runId)?.phase).toBe("updated")
  await q.close()
})
test("given a live enqueue that hits lock_timeout when the lock clears then the scheduled retry drains the queued item automatically", async () => {
  // given
  await make()
  const id = await child("retry-writer", true)
  const originalAcquire = guard.acquire
  let blocked = true
  guard = {
    ...guard,
    async acquire(request) {
      if (blocked) {
        throw new AtomicError("lock_timeout", { operation: "merge lock", sideEffectsPossible: false, retryable: true })
      }
      return originalAcquire(request)
    },
  }
  const integrated = Promise.withResolvers<void>()
  const append = journal.append
  journal = {
    ...journal,
    async append(line: Parameters<typeof append>[0]) {
      await append(line)
      if (line.kind === "merge" && line.item.workspace === id && line.item.phase === "integrated") {
        integrated.resolve()
      }
    },
  }
  const q = createMergeQueue({
    client: f.client,
    guard,
    journal,
    gate: createCheckoutGate(),
    slot: createCheckoutGate(),
    recovered: Promise.resolve(),
    invalidate: () => {},
    lockRetryDelayMs: 25,
  })
  try {
    // when
    await expect(q.enqueue(id)).rejects.toMatchObject({ code: "lock_timeout" })
    expect(q.busy()).toBe(true)
    expect(journal.state.merges.get(id)?.phase).toBe("queued")
    blocked = false
    await integrated.promise
    // then
    expect(journal.state.merges.get(id)?.phase).toBe("integrated")
    expect((await guard.store.load(id)).phase).toBe("integrated")
  } finally {
    await q.close()
  }
})
