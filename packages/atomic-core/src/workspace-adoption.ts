import { OWNER_FILE, type OwnerProbe } from "@oh-my-opencode/isolation-core/owner"
import { randomUUID } from "node:crypto"
import { mkdir, open, rename, rmdir } from "node:fs/promises"
import { join } from "node:path"
import type { AtomicClient } from "./client"
import { LifecycleRunSchema, workspaceCommands } from "./client-workspace"
import type { AtomicWorkspaceDescriptor } from "./workspace-descriptor"
import { lifecycleMatches, workspaceLifecycle } from "./workspace-lifecycle"
import { markWorkspace, verifiedSandbox, workspaceMarkerHash, workspaceOwner } from "./workspace-owner"
import { directory, sandboxCwd, workspaceError } from "./workspace-paths"
import type { WorkspaceStore } from "./workspace-store"

export type AtomicWorkspaceAdoption = {
  readonly owner: { readonly host: { readonly pid: number } }
  readonly sessionId: string
  readonly executor: AtomicWorkspaceDescriptor["executor"]
}

export type AtomicWorkspaceAdoptionResult =
  | { readonly kind: "settle_only"; readonly descriptor: AtomicWorkspaceDescriptor }
  | { readonly kind: "resumed"; readonly descriptor: AtomicWorkspaceDescriptor; readonly cwd: string }

const resumablePhases = new Set<AtomicWorkspaceDescriptor["phase"]>(["created", "running", "stopped"])

export async function adoptWorkspace(
  context: {
    readonly client: AtomicClient
    readonly store: WorkspaceStore
    readonly ownerProbe: OwnerProbe
    readonly admitWriter: () => Promise<void>
  },
  id: string,
  request: AtomicWorkspaceAdoption,
): Promise<AtomicWorkspaceAdoptionResult> {
  const { client, store, ownerProbe } = context
  const item = await store.load(id)
  if (request.owner.host.pid !== process.pid) {
    throw mismatch("Only the current process can claim a workspace.")
  }
  const markerHash = await workspaceMarkerHash(item)
  const pending = item.pending_adoption
  const interrupted = pending !== undefined && markerHash === pending.marker_hash
  if (interrupted && (pending.session_id !== request.sessionId || pending.executor !== request.executor)) {
    throw mismatch("Recover the in-flight adoption with the original session and executor.")
  }
  const marked = interrupted
    ? { ...item, owner: { host: { pid: pending.host_pid } }, owner_marker_hash: markerHash }
    : item
  // A child must still be proven dead when the host is the caller.
  const probe: OwnerProbe = {
    pidAlive: (pid, identity) =>
      pid === process.pid && (marked.owner.child?.kind !== "process" || marked.owner.child.pid !== pid)
        ? "dead"
        : ownerProbe.pidAlive(pid, identity),
    ...(ownerProbe.hostSessionAlive === undefined ? {} : { hostSessionAlive: ownerProbe.hostSessionAlive }),
  }
  if ((await workspaceOwner(marked, probe)) !== "dead") {
    throw mismatch("The previous owner or child is live, foreign, or not verifiably dead.")
  }
  if (!resumablePhases.has(item.phase)) return { kind: "settle_only", descriptor: item }
  await context.admitWriter()
  await verifiedSandbox(client, item)
  const cwd = sandboxCwd(item.sandbox_dir, item.relative_cwd)
  if (!(await directory(cwd))) throw mismatch("The saved workspace cwd is absent.")
  const owner = { host: request.owner.host }
  const operationId = randomUUID()
  const stage = join(item.base_dir, `.adopt-${operationId}`)
  const nextHash = await stageMarker({ ...item, owner }, stage)
  const prepared = await store.save(
    {
      ...marked,
      operation_id: operationId,
      pending_adoption: {
        host_pid: owner.host.pid,
        marker_hash: nextHash,
        session_id: request.sessionId,
        executor: request.executor,
      },
    },
    { kind: "adopting", previous_owner: marked.owner },
  )
  await rename(join(stage, OWNER_FILE), join(item.base_dir, OWNER_FILE))
  await using markerDirectory = await open(item.base_dir, "r")
  await markerDirectory.sync()
  await rmdir(stage)

  const { pending_adoption: _pending, ...rest } = prepared
  const next = {
    ...rest,
    owner,
    owner_marker_hash: nextHash,
    session_id: request.sessionId,
    executor: request.executor,
    phase: "running",
    lifecycle_ended: false,
    lifecycle_run_id: undefined,
    lifecycle_receipt: undefined,
    stopped_source: undefined,
  } as const
  const run = await adoptLifecycle(client, item, next, interrupted)
  const descriptor = await store.save(
    { ...next, lifecycle_run_id: run.id },
    {
      kind: "adopted",
      previous_owner: marked.owner,
      lifecycle: run.kind,
    },
  )
  return { kind: "resumed", descriptor, cwd }
}

async function stageMarker(item: AtomicWorkspaceDescriptor, stage: string): Promise<string> {
  await mkdir(stage, { mode: 0o700 })
  return markWorkspace({ ...item, base_dir: stage })
}

async function adoptLifecycle(
  client: AtomicClient,
  previous: AtomicWorkspaceDescriptor,
  next: AtomicWorkspaceDescriptor,
  interrupted: boolean,
) {
  const cwd = previous.repository_root
  const commands = client[workspaceCommands]
  // An interrupted begin may have created a replacement without durably returning its id.
  const status = await client.lifecycleStatus({ cwd })
  const binding =
    interrupted &&
    [...status.lifecycles, ...status.stale_lifecycles]
      .map((run) => LifecycleRunSchema.parse(run))
      .some((run) => run.run_id !== previous.lifecycle_run_id && lifecycleMatches(run, next))
      ? next
      : previous
  const run = await workspaceLifecycle(client, binding)
  if (
    run !== undefined &&
    lifecycleMatches(run, next) &&
    status.lifecycles.some((active) => active.run_id === run.run_id)
  ) {
    const renewed = await commands.lifecycleRenew({ cwd, run: run.run_id, ttlSeconds: next.lease_seconds })
    if (renewed.run_id !== run.run_id || !lifecycleMatches(renewed, next)) throw mismatch("Invalid renewal receipt.")
    return { id: renewed.run_id, kind: "renewed" } as const
  }
  if (run !== undefined) {
    const ended = await commands.lifecycleEnd({ cwd, run: run.run_id })
    if (ended.lifecycle.run_id !== run.run_id || !lifecycleMatches(ended.lifecycle, binding))
      throw mismatch("Invalid lifecycle end receipt.")
  }
  const created = await commands.lifecycleBegin({
    cwd,
    view: next.view,
    workdir: next.sandbox_dir,
    session: next.session_id,
    executor: next.executor,
    workItem: next.work_item,
    ttlSeconds: next.lease_seconds,
  })
  if (!lifecycleMatches(created, next)) throw mismatch("Invalid replacement lifecycle receipt.")
  return { id: created.run_id, kind: "began" } as const
}

function mismatch(message: string) {
  return workspaceError("ownership_mismatch", "adopt", message)
}
