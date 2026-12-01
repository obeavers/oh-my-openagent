import { afterEach, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import type { ManagerStartSpec } from "../manager/types"
import type { TaskRecord } from "../state"
import { ownedTaskState } from "../store/__fixtures__/owned-task-state"
import * as crashed from "./__fixtures__/reattached-run"
import type { DagIntegrationReceipt } from "./atomic-integration"
import { createDagManager, type DagRunRecordV1 } from "./manager"
import { DagNodeControlError } from "./node-control-context"
import type { DagTaskOwner } from "./owner"
import { createDagRecovery } from "./recovery"
import { applyDagSchedulerEvent } from "./scheduler"
import type { DagNodeId } from "./types"
import {
  cleanupTempProjects,
  definition,
  node,
  frontierFixture,
  FrontierFakeManager,
  runId,
  tempProject,
  timeout,
} from "./scheduler-frontier.test-harness"
import { createDagFileStore } from "./store"
import type { DagNode, DagRunId } from "./types"
afterEach(cleanupTempProjects)

const receiptOf = (id: string): DagIntegrationReceipt => ({
  workspace_id: "workspace-" + id,
  generation: "generation-" + id,
  lifecycle: { sessions: [], views: ["workspace-" + id], change_hashes: ["change-" + id] },
})

function workspace(id: string, run: DagRunId, phase: "integrated" | "promoting" = "integrated") {
  const { workspace_id, generation, lifecycle } = receiptOf(id)
  return {
    provider: "atomic" as const,
    apply: true,
    promotion: "manual" as const,
    descriptor: {
      schema_version: 1 as const,
      provider: "atomic" as const,
      workspace_id,
      view: workspace_id,
      run_id: run,
      source_view: "omo-run-" + run,
      target_view: "omo-run-" + run,
      phase,
      lifecycle_ended: true,
      ...(phase === "integrated" ? { integrated_generation: generation } : {}),
      stopped_source: { state: generation, hashes: lifecycle.change_hashes, files: [] },
      lifecycle_receipt: lifecycle,
      session_id: id,
      executor: "pi" as const,
      operation_id: id,
      work_item: "fixture",
      owner: { host: { pid: 1 } },
      lease_seconds: 60,
      repository_root: "/fixture",
      base_dir: "/fixture/base",
      sandbox_dir: "/fixture/base/tree",
      relative_cwd: "",
      base_state: "initial",
    },
  }
}

type Finish = { readonly workspaces: readonly string[] }

class AtomicTasks extends FrontierFakeManager {
  readonly inputs = new Map<string, readonly string[]>()
  readonly finished: (readonly string[])[] = []
  readonly discarded: Array<{
    readonly runId: string
    readonly workspaceIds?: readonly string[]
    readonly preserveRunView?: boolean
  }> = []
  constructor(readonly missing?: string) {
    super()
  }
  override startOwned(spec: ManagerStartSpec, owner: DagTaskOwner) {
    if (!spec.isolated || spec.atomicRunId !== runId) throw Error("admitted outside the run")
    this.inputs.set(owner.nodeId, spec.predecessorWorkspaces ?? [])
    return super.startOwned(spec, owner)
  }
  override async waitFor(id: string): Promise<TaskRecord> {
    const t = await super.waitFor(id)
    return !t.owner || t.name === this.missing ? t : { ...t, workspace: workspace(t.owner.nodeId, runId) }
  }
  override async cancelTask(taskId: string) {
    const task = this.get(taskId)
    const previous_status = task?.status ?? "running"
    if (task?.owner?.nodeId !== undefined) this.complete(String(task.owner.nodeId), "cancelled")
    return { kind: "cancelled" as const, task_id: taskId, previous_status }
  }
  async finishAtomicRun(run: Finish) {
    this.finished.push(run.workspaces)
    return "manual" as const
  }
  async discardAtomicRun(run: {
    readonly sessionId: string
    readonly runId: string
    readonly kind?: "tasks" | "teams"
    readonly workspaceIds?: readonly string[]
    readonly preserveRunView?: boolean
  }) {
    this.discarded.push({
      runId: run.runId,
      workspaceIds: run.workspaceIds,
      preserveRunView: run.preserveRunView,
    })
  }
}

for (const missing of [undefined, "C"]) {
  test(
    missing
      ? "a child without integration evidence fails only its dependents"
      : "the join consumes both journaled predecessor receipts, including on replay",
    async () => {
      // given
      const manager = new AtomicTasks(missing)
      const { scheduler, store, events } = frontierFixture(
        definition([node("A"), node("B", ["A"]), node("C", ["A"]), node("D", ["B", "C"]), node("E", ["B"])]),
        manager,
        { atomic: true },
      )
      const initial = scheduler.snapshot()
      // when
      const run = scheduler.run()
      for (const id of ["A", "B", "C", "E", ...(missing ? [] : ["D"])]) {
        await manager.whenStarted(id)
        manager.complete(id)
      }
      const result = await run
      // then
      expect(manager.inputs.get("B")).toEqual(["workspace-A"])
      expect(manager.inputs.get("C")).toEqual(["workspace-A"])
      expect(manager.inputs.get("E")).toEqual(["workspace-B"])
      expect(manager.inputs.get("D")).toEqual(missing ? undefined : ["workspace-B", "workspace-C"])
      expect(result.status).toBe(missing ? "failed" : "completed")
      expect(result.atomic_promotion).toBe(missing ? undefined : "manual")
      expect(manager.finished).toEqual(missing ? [] : [["A", "B", "C", "D", "E"].map((id) => "workspace-" + id)])
      const replayed = events().reduce((checkpoint, e) => applyDagSchedulerEvent(checkpoint, e), initial)
      expect(replayed.nodes.map((n) => [n.id, n.state, n.atomic_receipt, n.error])).toEqual(
        result.nodes.map((n) => [n.id, n.state, n.atomic_receipt, n.error]),
      )
      expect(store.readCheckpoint<DagRunRecordV1>(runId)?.nodes.find((n) => n.id === "D")?.state).toBe(
        missing ? "skipped" : "completed",
      )
    },
  )
}

class CrashedTasks extends crashed.LongRunningTaskManager {
  readonly inputs = new Map<string, readonly string[]>()
  readonly finished: (readonly string[])[] = []
  readonly reconciled: string[] = []
  override startOwned(spec: ManagerStartSpec, owner: DagTaskOwner) {
    this.inputs.set(owner.nodeId, spec.predecessorWorkspaces ?? [])
    return super.startOwned(spec, owner)
  }
  override async waitFor(id: string): Promise<TaskRecord> {
    const t = await super.waitFor(id)
    return t.owner ? { ...t, workspace: workspace(t.owner.nodeId, crashed.runId) } : t
  }
  // Stands in for the workspace service: it verifies an interrupted insert and never submits it again.
  async recoverAtomicCompletion(record: TaskRecord): Promise<TaskRecord> {
    this.reconciled.push(record.task_id)
    const settled = { ...record, status: "completed" as const, workspace: workspace("C", crashed.runId) }
    this.add(settled)
    return settled
  }
  async finishAtomicRun(run: Finish) {
    this.finished.push(run.workspaces)
    return "manual" as const
  }
}

async function resume(
  nodes: Parameters<typeof definition>[0],
  states: Readonly<Record<string, Partial<DagNode>>>,
  staged?: TaskRecord,
) {
  const store = createDagFileStore(ownedTaskState(tempProject()))
  const manager = new CrashedTasks()
  const paused = crashed.pausedRecord(definition(nodes), states)
  store.writeCheckpoint(crashed.runId, { ...paused, atomic_run_view: "omo-run-" + crashed.runId })
  if (staged) manager.add(staged)
  const recovery = createDagRecovery({ store, taskManager: manager, hostPid: 101, isProcessAlive: () => false })
  const resumed = recovery.resumePausedRuns(crashed.parentSessionId)
  const [outcome] = await Promise.race([resumed, timeout("the resumed run to settle")])
  return { manager, store, record: outcome?.record }
}

test("a resumed run reconciles the interrupted child once and admits the join from journaled receipts", async () => {
  // given a crash after A and B were journaled, while C's staged result was still being inserted
  const done = (id: string) => ({ state: "completed" as const, taskId: "task-" + id, atomic_receipt: receiptOf(id) })
  const staged = {
    ...crashed.taskRecord(crashed.owner("C"), "running"),
    final_response: "done C",
    workspace: { ...workspace("C", crashed.runId, "promoting"), settling_epoch: 1 },
  }
  // when
  const { manager, store, record } = await resume(
    [node("A"), node("B", ["A"]), node("C", ["A"]), node("D", ["B", "C"])],
    { A: done("A"), B: done("B"), C: { state: "running", taskId: "task-C", attempt: 1 } },
    staged,
  )
  // then no journaled predecessor is reconciled or started again
  expect(manager.reconciled).toEqual(["task-C"])
  expect(manager.startOwnedCalls).toEqual(["D"])
  expect(manager.inputs.get("D")).toEqual(["workspace-B", "workspace-C"])
  expect(manager.finished).toEqual([["A", "B", "C", "D"].map((id) => "workspace-" + id)])
  expect([record?.status, record?.atomic_promotion]).toEqual(["completed", "manual"])
  const journaled = store
    .readEvents(crashed.runId, 0, { limit: 200 })
    .events.flatMap((e) => (e.type === "dag.node.transitioned" && e.atomic_receipt ? [`${e.nodeId}:${e.to}`] : []))
  expect(journaled).toEqual(["C:completed", "D:completed"])
})

test("a run with a cancelled node keeps its partial view for the human", async () => {
  // given a node cancelled while the run was paused, beside a chain that still integrates
  const { manager, record } = await resume([node("A"), node("B", ["A"]), node("X")], {
    A: { state: "completed", taskId: "task-A", atomic_receipt: receiptOf("A") },
    X: { state: "cancelled" },
  })
  // then
  expect(manager.inputs.get("B")).toEqual(["workspace-A"])
  expect([record?.status, record?.atomic_promotion]).toEqual(["completed", "review_required"])
  expect(manager.finished).toEqual([])
})

test("disabled scheduler emits the unchanged PR 36 WAL bytes", async () => {
  // given
  const manager = new FrontierFakeManager(),
    { scheduler, store } = frontierFixture(definition([node("leaf")]), manager)
  // when
  const running = scheduler.run()
  await manager.whenStarted("leaf")
  manager.complete("leaf")
  await running
  // then
  expect(
    createHash("sha256")
      .update(readFileSync(store.paths.event(runId)))
      .digest("hex"),
  ).toBe("d64619b7b4314a0ea574b15ea02d284eb313e672b22e55a7bc99b43476275da0")
})

test("#given an Atomic DAG run where the first node fails #when the run settles #then discardAtomicRun cleans up the empty run view", async () => {
  // given
  const manager = new AtomicTasks()
  const { scheduler } = frontierFixture(definition([node("A"), node("B", ["A"])]), manager, { atomic: true })

  // when
  const running = scheduler.run()
  await manager.whenStarted("A")
  manager.complete("A", "error")
  const result = await running

  // then
  expect(result.status).toBe("failed")
  expect(manager.finished).toEqual([])
  expect(manager.discarded).toEqual([{ runId, workspaceIds: [], preserveRunView: false }])
})

test("#given an Atomic DAG run that is cancelled before any node integrates #when cancel finishes #then discardAtomicRun cleans up the empty run view", async () => {
  // given
  const manager = new AtomicTasks()
  const { scheduler } = frontierFixture(definition([node("A")]), manager, { atomic: true })

  // when
  const running = scheduler.run()
  await manager.whenStarted("A")
  await scheduler.cancel(runId, "user cancelled")
  const result = await running

  // then
  expect(result.status).toBe("cancelled")
  expect(manager.discarded).toEqual([{ runId, workspaceIds: [], preserveRunView: false }])
})

test("#given createDagManager creates a run view #when persisting the new run throws #then discardRunView cleans up the orphaned view", async () => {
  // given
  const baseStore = createDagFileStore(ownedTaskState(tempProject()))
  const discarded: Array<{ sessionId: string; runId: string }> = []
  const brokenStore = {
    ...baseStore,
    writeKey: () => {
      throw new Error("disk full while writing key")
    },
  }
  const dagManager = createDagManager({
    store: brokenStore,
    newRunId: () => "dag_persist_fail" as DagRunId,
    createRunView: async (_sessionId, id) => `omo-run-${id}`,
    discardRunView: async (sessionId, id) => {
      discarded.push({ sessionId, runId: id })
    },
  })

  // when
  await expect(
    dagManager.start({
      definition: definition([node("A")]),
      parentSessionId: "sess-1",
      rootSessionId: "sess-1",
    }),
  ).rejects.toThrow("disk full while writing key")

  // then
  expect(discarded).toEqual([{ sessionId: "sess-1", runId: "dag_persist_fail" }])
})

test("#given a failed Atomic DAG node with a settle-only workspace #when sendToNode tries to revive it #then it refuses as node_not_continuable and releases the run lease", async () => {
  // given
  let sendCalls = 0
  class SettleOnlyAtomicTasks extends AtomicTasks {
    override async sendToTask(): Promise<never> {
      sendCalls += 1
      throw new Error("sendToTask must not be called for settle-only Atomic workspaces")
    }
  }
  const manager = new SettleOnlyAtomicTasks("A")
  const { scheduler, store } = frontierFixture(definition([node("A")]), manager, { atomic: true })
  const running = scheduler.run()
  await manager.whenStarted("A")
  manager.complete("A", "error")
  const failed = await running
  expect(failed.status).toBe("failed")
  const taskId = failed.nodes.find((entry) => entry.id === "A")?.taskId
  if (taskId === undefined) throw new Error("expected task id for failed node A")
  const record = manager.get(taskId)
  if (record === undefined) throw new Error("expected task record for failed node A")
  Object.assign(record, { workspace: workspace("A", runId, "integrated") })

  // when
  let caught: unknown
  try {
    await scheduler.sendToNode(runId, "A" as DagNodeId, "try again")
  } catch (error) {
    caught = error
  }

  // then
  expect(caught).toBeInstanceOf(DagNodeControlError)
  expect((caught as DagNodeControlError).code).toBe("node_not_continuable")
  expect((caught as DagNodeControlError).message).toContain("settle-only")
  expect((caught as DagNodeControlError).message).toContain("Retry the node")
  expect(sendCalls).toBe(0)
  const persisted = store.readCheckpoint<DagRunRecordV1 & { readonly leaseHolderPid?: number }>(runId)
  expect(persisted?.leaseHolderPid).toBeUndefined()
})

test("#given an Atomic DAG with curated read-only nodes #when the frontier runs #then read-only nodes skip isolation and writers inherit transitive isolated predecessors", async () => {
  // given
  const admitted = new Map<string, { isolated?: boolean; atomicRunId?: string; predecessors?: readonly string[] }>()
  class MixedAtomicTasks extends FrontierFakeManager {
    readonly finished: (readonly string[])[] = []
    override startOwned(spec: ManagerStartSpec, owner: DagTaskOwner) {
      admitted.set(owner.nodeId, {
        isolated: spec.isolated,
        atomicRunId: spec.atomicRunId,
        predecessors: spec.predecessorWorkspaces,
      })
      return super.startOwned(spec, owner)
    }
    override async waitFor(id: string): Promise<TaskRecord> {
      const t = await super.waitFor(id)
      const isReadonly = t.owner?.nodeId === "explore1" || t.owner?.nodeId === "explore2"
      return !t.owner || isReadonly ? t : { ...t, workspace: workspace(t.owner.nodeId, runId) }
    }
    async finishAtomicRun(input: Finish) {
      this.finished.push(input.workspaces)
      return "manual" as const
    }
  }
  const manager = new MixedAtomicTasks()
  const exploreNode = (id: string, dependsOn?: readonly string[]) => ({
    id,
    subagent_type: "explore",
    prompt: `inspect ${id}`,
    ...(dependsOn ? { dependsOn } : {}),
  })
  const { scheduler } = frontierFixture(
    definition([
      exploreNode("explore1"),
      node("writerA", ["explore1"]),
      exploreNode("explore2", ["writerA"]),
      node("writerB", ["explore2"]),
    ]),
    manager,
    { atomic: true },
  )

  // when
  const running = scheduler.run()
  await manager.whenStarted("explore1")
  manager.complete("explore1")
  await manager.whenStarted("writerA")
  manager.complete("writerA")
  await manager.whenStarted("explore2")
  manager.complete("explore2")
  await manager.whenStarted("writerB")
  manager.complete("writerB")
  const result = await running

  // then
  expect(result.status).toBe("completed")
  expect(admitted.get("explore1")).toEqual({ isolated: undefined, atomicRunId: undefined, predecessors: undefined })
  expect(admitted.get("writerA")).toEqual({ isolated: true, atomicRunId: runId, predecessors: [] })
  expect(admitted.get("explore2")).toEqual({ isolated: undefined, atomicRunId: undefined, predecessors: undefined })
  expect(admitted.get("writerB")).toEqual({ isolated: true, atomicRunId: runId, predecessors: ["workspace-writerA"] })
  expect(manager.finished).toEqual([["workspace-writerA", "workspace-writerB"]])
})

test("#given a DAG with only curated read-only nodes #when createDagManager starts #then createRunView receives expectedChildren 0", async () => {
  // given
  const seenExpected: number[] = []
  const store = createDagFileStore(ownedTaskState(tempProject()))
  const dagManager = createDagManager({
    store,
    newRunId: () => "dag_readonly_only" as DagRunId,
    createRunView: async (_sessionId, _id, expectedChildren) => {
      seenExpected.push(expectedChildren)
      return expectedChildren > 0 ? "omo-run-unexpected" : undefined
    },
  })

  // when
  const started = await dagManager.start({
    definition: definition([{ id: "scan", subagent_type: "explore", prompt: "inspect repo" }]),
    parentSessionId: "sess-ro",
    rootSessionId: "sess-ro",
  })

  // then
  expect(seenExpected).toEqual([0])
  expect(store.readCheckpoint<DagRunRecordV1>(started.snapshot.runId)?.atomic_run_view).toBeUndefined()
})
