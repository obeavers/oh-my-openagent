import type { AtomicClient } from "./client"
import { LifecycleRunSchema, type LifecycleRun, workspaceCommands } from "./client-workspace"
import type { AtomicWorkspaceDescriptor } from "./workspace-descriptor"
import { workspaceError } from "./workspace-paths"

export function lifecycleMatches(run: LifecycleRun, descriptor: AtomicWorkspaceDescriptor) {
  return (
    run.owner_agent === "omo" &&
    run.owner_session_id === descriptor.session_id &&
    run.executor_agent === descriptor.executor &&
    run.work_item_id === descriptor.work_item &&
    run.view === descriptor.view &&
    run.workdir === descriptor.sandbox_dir &&
    (descriptor.lifecycle_run_id === undefined || run.run_id === descriptor.lifecycle_run_id)
  )
}

export async function workspaceLifecycle(client: AtomicClient, descriptor: AtomicWorkspaceDescriptor) {
  const result = await client.lifecycleStatus({ cwd: descriptor.repository_root })
  const found = [...result.lifecycles, ...result.stale_lifecycles]
    .map((run) => LifecycleRunSchema.parse(run))
    .filter(
      (run) =>
        run.view === descriptor.view ||
        run.workdir === descriptor.sandbox_dir ||
        run.run_id === descriptor.lifecycle_run_id,
    )
  const run = found[0]
  if (found.length > 1 || (run !== undefined && !lifecycleMatches(run, descriptor))) {
    throw workspaceError(
      "ownership_mismatch",
      "workspace lifecycle",
      "Conflicting lifecycle ownership; the workspace was retained.",
    )
  }
  return run
}

export async function endWorkspaceLifecycle(client: AtomicClient, descriptor: AtomicWorkspaceDescriptor) {
  const run = await workspaceLifecycle(client, descriptor)
  if (run === undefined) {
    if (descriptor.lifecycle_ended || descriptor.phase === "allocating") return
    throw workspaceError("operation_indeterminate", "lifecycle end", "The lifecycle has no verifiable end receipt.")
  }
  const ended = await client[workspaceCommands].lifecycleEnd({ cwd: descriptor.repository_root, run: run.run_id })
  if (!lifecycleMatches(ended.lifecycle, descriptor) || ended.lifecycle.run_id !== run.run_id) {
    throw workspaceError("operation_indeterminate", "lifecycle end", "Unexpected lifecycle end receipt.", true)
  }
  const { sessions, change_hashes, views } = ended
  return { sessions, change_hashes, views }
}
