import { afterEach, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import type { TaskRecord } from "../state"
import type { ManagerStartSpec } from "../manager/types"
import type { DagTaskOwner } from "./owner"
import {
  cleanupTempProjects,
  definition,
  node,
  frontierFixture,
  FrontierFakeManager,
  runId,
} from "./scheduler-frontier.test-harness"
import { applyDagSchedulerEvent } from "./scheduler"
import type { DagRunRecordV1 } from "./manager"
afterEach(cleanupTempProjects)

class AtomicTasks extends FrontierFakeManager {
  readonly inputs = new Map<string, readonly string[]>()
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
    if (!t.owner || t.name === this.missing) return t
    const workspace_id = "workspace-" + t.owner.nodeId,
      generation = "generation-" + t.owner.nodeId
    return {
      ...t,
      workspace: {
        provider: "atomic",
        apply: true,
        promotion: "manual",
        descriptor: {
          schema_version: 1,
          provider: "atomic",
          workspace_id,
          view: workspace_id,
          run_id: runId,
          source_view: "omo-run-" + runId,
          target_view: "omo-run-" + runId,
          phase: "integrated",
          lifecycle_ended: true,
          integrated_generation: generation,
          stopped_source: { state: generation, hashes: [id], files: [] },
          lifecycle_receipt: { sessions: [], views: [workspace_id], change_hashes: [id] },
          session_id: id,
          executor: "pi",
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
      },
    }
  }
  async finishAtomicRun() {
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
