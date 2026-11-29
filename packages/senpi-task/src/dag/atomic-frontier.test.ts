import { afterEach, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import type { ManagerStartSpec } from "../manager/types"
import type { TaskRecord } from "../state"
import { ownedTaskState } from "../store/__fixtures__/owned-task-state"
import * as crashed from "./__fixtures__/reattached-run"
import type { DagIntegrationReceipt } from "./atomic-integration"
import type { DagRunRecordV1 } from "./manager"
import type { DagTaskOwner } from "./owner"
import { createDagRecovery } from "./recovery"
import { applyDagSchedulerEvent } from "./scheduler"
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
  async finishAtomicRun(run: Finish) {
    this.finished.push(run.workspaces)
    return "manual" as const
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
}, 30_000)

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
}, 30_000)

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
