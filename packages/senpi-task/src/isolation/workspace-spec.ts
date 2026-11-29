import type { AtomicWorkspaceDescriptor } from "@oh-my-opencode/atomic-core"
import type { TaskIsolationSpec } from "../state/types"

export type AtomicTaskWorkspace = {
  readonly provider: "atomic"
  readonly descriptor: AtomicWorkspaceDescriptor
  readonly settling_epoch?: number
  readonly apply: boolean
  readonly promotion: "manual" | "on_success"
}

export type TaskWorkspaceSpec =
  { readonly provider?: "legacy"; readonly isolation: TaskIsolationSpec } | AtomicTaskWorkspace
