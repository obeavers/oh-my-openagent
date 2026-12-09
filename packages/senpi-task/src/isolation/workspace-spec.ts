import type { AtomicAuditSummary, AtomicWorkspaceDescriptor } from "@oh-my-opencode/atomic-core"
import type { TaskIsolationSpec } from "../state/types"

export type AtomicTaskWorkspace = {
  readonly provider: "atomic"
  readonly descriptor: AtomicWorkspaceDescriptor
  readonly audit_summary?: AtomicAuditSummary
  readonly settling_epoch?: number
  readonly apply: boolean
  readonly promotion: "manual" | "on_success"
}

export type TaskWorkspaceSpec =
  { readonly provider?: "legacy"; readonly isolation: TaskIsolationSpec } | AtomicTaskWorkspace

const RESUMABLE_ATOMIC_PHASES: ReadonlySet<AtomicWorkspaceDescriptor["phase"]> = new Set([
  "created",
  "running",
  "stopped",
])

export function atomicWorkspaceUnrevivableReason(
  record: {
    readonly workspace?: AtomicTaskWorkspace
    readonly notification: { readonly run_epoch: number }
    readonly final_response?: string
  },
  warmResident: boolean,
): string | undefined {
  const workspace = record.workspace
  if (workspace === undefined) return undefined
  const { descriptor } = workspace
  if (!RESUMABLE_ATOMIC_PHASES.has(descriptor.phase)) {
    return `Atomic workspace ${descriptor.workspace_id} is in settle-only phase "${descriptor.phase}" and cannot be revived`
  }
  if (workspace.settling_epoch === record.notification.run_epoch && Boolean(record.final_response)) {
    return `Atomic workspace ${descriptor.workspace_id} already settled its completed turn and cannot be revived`
  }
  if (warmResident && (descriptor.lifecycle_ended || descriptor.phase !== "running")) {
    return `Atomic workspace ${descriptor.workspace_id} has already ended (${descriptor.phase}) and cannot be revived in place`
  }
  return undefined
}
