import { AtomicError, type AtomicWorkspaceDescriptor } from "@oh-my-opencode/atomic-core"
import { CURATED_READONLY_AGENT_NAMES } from "../agents/builtin"
import type { TaskRecord } from "../state"
import { dagNodeTransitionedEvent } from "./events"
import type { DagRunRecordV1 } from "./manager"
import type { DagNode, DagNodeId } from "./types"

export function isReadonlyAtomicDagNode(node: Pick<DagNode, "route">): boolean {
  return node.route.kind !== "category" && CURATED_READONLY_AGENT_NAMES.has(node.route.agent)
}

export function collectIsolatedPredecessors(
  run: DagRunRecordV1,
  dependsOn: readonly DagNodeId[],
): readonly DagNodeId[] {
  const result: DagNodeId[] = []
  const seen = new Set<DagNodeId>()
  const queue = [...dependsOn]
  while (queue.length > 0) {
    const id = queue.shift()
    if (id === undefined || seen.has(id)) continue
    seen.add(id)
    const node = run.nodes.find((candidate) => candidate.id === id)
    if (node === undefined) continue
    if (isReadonlyAtomicDagNode(node)) {
      queue.push(...node.dependsOn)
      continue
    }
    result.push(id)
  }
  return result
}

export type DagIntegrationReceipt = {
  readonly workspace_id: string
  readonly generation: string
  readonly lifecycle: NonNullable<AtomicWorkspaceDescriptor["lifecycle_receipt"]>
}

function receipt(run: DagRunRecordV1, node: DagNode, task?: TaskRecord): DagIntegrationReceipt | undefined {
  const item = task?.workspace?.descriptor
  if (
    !item ||
    task?.task_id !== node.taskId ||
    task.owner?.nodeId !== node.id ||
    task.owner.runId !== run.runId ||
    item.run_id !== run.runId ||
    item.target_view !== run.atomic_run_view ||
    item.phase !== "integrated" ||
    !item.lifecycle_ended ||
    !item.lifecycle_receipt ||
    !item.integrated_generation ||
    item.integrated_generation !== item.stopped_source?.state
  )
    return undefined
  return { workspace_id: item.workspace_id, generation: item.integrated_generation, lifecycle: item.lifecycle_receipt }
}

export function atomicCompletion(run: DagRunRecordV1, node: DagNode, task: TaskRecord) {
  const integrated = receipt(run, node, task)
  return (
    integrated &&
    dagNodeTransitionedEvent({
      nodeId: node.id,
      from: node.state,
      to: "completed",
      reason: { kind: "succeeded" },
      atomic_receipt: integrated,
    })
  )
}

export function nonIntegratedRunWorkspaces(
  run: DagRunRecordV1,
  get: (id: string) => TaskRecord | undefined,
): { readonly workspaceIds: readonly string[]; readonly hasIntegratedWork: boolean } {
  const workspaceIds: string[] = []
  let hasIntegratedWork = false
  for (const node of run.nodes) {
    if (node.atomic_receipt !== undefined) {
      hasIntegratedWork = true
      continue
    }
    if (node.taskId === undefined) continue
    const workspaceId = get(node.taskId)?.workspace?.descriptor.workspace_id
    if (workspaceId !== undefined) workspaceIds.push(workspaceId)
  }
  return { workspaceIds: [...new Set(workspaceIds)], hasIntegratedWork }
}

export function predecessorWorkspace(run: DagRunRecordV1, id: DagNodeId, get: (id: string) => TaskRecord | undefined) {
  const node = run.nodes.find((candidate) => candidate.id === id)
  // Old checkpoints predate receipt-bearing transitions. Only the matching integrated task can upgrade them.
  const integrated = node?.atomic_receipt ?? (node?.taskId ? receipt(run, node, get(node.taskId)) : undefined)
  if (node?.state !== "completed" || !integrated)
    throw new AtomicError("promotion_conflict", {
      operation: "DAG admission",
      message: `Predecessor ${id} lacks its verified run receipt.`,
      sideEffectsPossible: false,
    })
  return integrated.workspace_id
}
