import { admitRunChild, loadRunView, verifyPredecessors } from "./run-view"
import { randomBytes, randomUUID } from "node:crypto"
import { mkdir, realpath, stat } from "node:fs/promises"
import { relative } from "node:path"
import type { AtomicClient } from "./client"
import { workspaceCommands } from "./client-workspace"
import { type AtomicWorkspaceDescriptor } from "./workspace-descriptor"
import { lifecycleMatches } from "./workspace-lifecycle"
import { markWorkspace, verifiedSandbox } from "./workspace-owner"
import { contains, digest, directory, sandboxCwd, workspaceError } from "./workspace-paths"
import type { WorkspaceStore } from "./workspace-store"
import type { AtomicWorkspaceHandoffRequest } from "./workspace-sandbox-handoff"

export type AtomicWorkspaceRequest = {
  readonly cwd: string
  readonly remediates?: string
  readonly runId?: string
  readonly predecessorWorkspaces?: readonly string[]
  readonly sourceView?: string
  readonly targetView?: string
  readonly sessionId: string
  readonly recorderSessionId?: string
  readonly executor: AtomicWorkspaceDescriptor["executor"]
  /** The lead's already-started intent. Creation never authors or updates it. */
  readonly workItem: string
  readonly leaseSeconds: number
  readonly handoff?: AtomicWorkspaceHandoffRequest
}

export async function allocateWorkspace(
  context: {
    readonly client: AtomicClient
    readonly store: WorkspaceStore
    readonly warn: (message: string) => void
  },
  request: AtomicWorkspaceRequest,
) {
  const { client, store } = context
  const { home, repository } = store.roots
  const cwd = await realpath(request.cwd)
  if (cwd === home || !contains(repository, cwd)) {
    throw workspaceError(
      "unsafe_path",
      "allocate",
      "The source cwd must be inside the canonical repository and distinct from HOME.",
    )
  }
  const source = await client.status({ cwd })
  const run = request.runId === undefined ? undefined : await loadRunView(client, store, request.runId)
  if (
    run &&
    (run.run.owner !== request.recorderSessionId || run.run.intent !== request.workItem || run.run.lead !== source.view)
  )
    throw workspaceError("ownership_mismatch", "allocate", "Run binding does not match the parent.")
  if (run?.run.settling) throw workspaceError("invalid_input", "allocate", "The run was submitted for lead promotion.")
  if (run && request.predecessorWorkspaces) await verifyPredecessors(store, run.run, request.predecessorWorkspaces)
  const sourceView = run?.view ?? request.sourceView ?? source.view
  if ((await realpath(source.repository_root)) !== repository || source.view !== (run?.run.lead ?? sourceView)) {
    throw workspaceError("ownership_mismatch", "allocate", "The source working copy does not match its assigned view.")
  }
  if (!source.clean || source.entries.length !== 0) {
    throw workspaceError(
      "invalid_input",
      "allocate",
      `Atomic source has ${source.entries.length} unrecorded entries. Adopt intended files with atomic add then atomic record, or atomic git import for history.`,
    )
  }
  const views = await client.viewList({ cwd: repository })
  if (run && request.targetView !== undefined && request.targetView !== run.view)
    throw workspaceError("ownership_mismatch", "allocate", "Run children cannot change the integration target.")
  if (
    run &&
    (await client.log({ cwd: repository, view: source.view, all: true })).some(
      (change) => !run.run.hashes.includes(change.hash),
    )
  )
    throw workspaceError(
      "promotion_conflict",
      "allocate",
      "The parent advanced beyond the run fork; retain the run instead of admitting a stale child.",
    )
  const targetView = request.targetView ?? sourceView
  if (views.current_view !== (run?.run.lead ?? targetView) || !views.views.some((view) => view.name === targetView)) {
    throw workspaceError(
      "ownership_mismatch",
      "allocate",
      "The canonical working copy is not on the assigned target view.",
    )
  }
  const intents = await client.intentList({ cwd: repository })
  if (!intents.some((intent) => intent.id === request.workItem && intent.status === "in_progress")) {
    throw workspaceError(
      "invalid_input",
      "allocate",
      "Use atomic_intent new and start before allocating member workspaces.",
    )
  }
  const id = `atomic-${digest(JSON.stringify([repository, request.sessionId, request.workItem, randomBytes(16).toString("hex")])).slice(0, 32)}`
  const { base_dir, sandbox_dir } = store.paths(id)
  let descriptor = await store.save({
    schema_version: 1,
    provider: "atomic",
    workspace_id: id,
    view: id,
    source_view: sourceView,
    target_view: targetView,
    repository_root: repository,
    base_dir,
    sandbox_dir,
    relative_cwd: relative(repository, cwd),
    owner: { host: { pid: process.pid } },
    phase: "allocating",
    operation_id: randomUUID(),
    base_state: run?.run.state ?? source.state,
    ...(request.remediates ? { remediates: request.remediates } : {}),
    ...(run ? { run_id: run.run.id, run_base_count: run.run.hashes.length } : {}),
    session_id: request.sessionId,
    ...(request.recorderSessionId ? { recorder_session_id: request.recorderSessionId } : {}),
    executor: request.executor,
    work_item: request.workItem,
    lease_seconds: request.leaseSeconds,
    lifecycle_ended: false,
  })
  if ((await stat(repository)).dev !== (await stat(store.roots.sandboxes)).dev) {
    context.warn("Atomic sandboxes are on a different filesystem; creation may use a full copy.")
  }
  await directory(store.roots.sandboxes)
  await mkdir(base_dir, { mode: 0o700 })
  descriptor = await store.save({ ...descriptor, owner_marker_hash: await markWorkspace(descriptor) })
  await client[workspaceCommands].sandboxCreate({
    cwd: repository,
    view: id,
    source: sourceView,
    destination: sandbox_dir,
  })
  const status = run ? await admitRunChild(client, descriptor, run.run) : await verifiedSandbox(client, descriptor)
  const executionCwd = sandboxCwd(sandbox_dir, descriptor.relative_cwd)
  if (
    !(await directory(executionCwd)) ||
    !status.clean ||
    status.entries.length !== 0 ||
    status.state !== descriptor.base_state
  ) {
    throw workspaceError(
      "operation_indeterminate",
      "allocate",
      "New workspace does not match the captured source.",
      true,
    )
  }
  descriptor = await store.save({ ...descriptor, phase: "created" })
  const lifecycle = await client[workspaceCommands].lifecycleBegin({
    cwd: repository,
    view: id,
    workdir: sandbox_dir,
    session: request.sessionId,
    executor: request.executor,
    workItem: request.workItem,
    ttlSeconds: request.leaseSeconds,
  })
  if (!lifecycleMatches(lifecycle, descriptor)) {
    throw workspaceError("operation_indeterminate", "lifecycle begin", "Atomic returned an unrelated lifecycle.", true)
  }
  descriptor = await store.save({ ...descriptor, phase: "running", lifecycle_run_id: lifecycle.run_id })
  return { descriptor, cwd: executionCwd }
}
