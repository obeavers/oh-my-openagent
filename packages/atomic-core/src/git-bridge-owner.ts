import type { OwnerProbe } from "@oh-my-opencode/isolation-core/owner"
import type { AtomicClient } from "./client"
import type { AtomicCallOptions } from "./client-runner"
import { RunMergeConflict } from "./run-materialization"
import { loadRunView, verifyPredecessors } from "./run-view"
import { type AtomicWorkspaceDescriptor, runViewId, workspaceId } from "./workspace-descriptor"
import { verifiedSandbox, workspaceOwner } from "./workspace-owner"
import { absent, workspaceError, workspaceRoots } from "./workspace-paths"
import { sameSet, viewSnapshot } from "./workspace-snapshot"
import { openWorkspaceStore, type WorkspaceStore } from "./workspace-store"

const OPERATION = "git shim publish"
const RUN_VIEW_PREFIX = "omo-run-"
const SETTLED_CHILD_PHASES = new Set<AtomicWorkspaceDescriptor["phase"]>(["integrated", "cleaned", "promoted"])

export type OwnedGitDraft =
  | { readonly kind: "workspace"; readonly descriptor: AtomicWorkspaceDescriptor }
  | { readonly kind: "run"; readonly view: string; readonly runId: string; readonly state: string }

function refuse(message: string): never {
  throw workspaceError("ownership_mismatch", OPERATION, message)
}

async function requireOwnedRunDraft(
  client: AtomicClient,
  store: WorkspaceStore,
  view: string,
): Promise<Extract<OwnedGitDraft, { readonly kind: "run" }>> {
  const runId = view.slice(RUN_VIEW_PREFIX.length)
  let loaded: Awaited<ReturnType<typeof loadRunView>>
  try {
    loaded = await loadRunView(client, store, runId)
  } catch (error) {
    if (absent(error) || error instanceof SyntaxError || error instanceof RunMergeConflict) {
      refuse("The run view is not a verified omo run draft in this repository.")
    }
    throw error
  }
  const { run } = loaded
  if (run.settling !== undefined && (!run.completed || run.settling !== run.state)) {
    refuse("The run view is currently settling or indeterminate and cannot be published.")
  }
  const children: AtomicWorkspaceDescriptor[] = []
  for (const id of await store.ids()) {
    const child = await store.load(id)
    if (child.run_id === runId) children.push(child)
  }
  const unsettledChild = children.find(
    (child) => child.pending_adoption !== undefined || !SETTLED_CHILD_PHASES.has(child.phase),
  )
  if (unsettledChild !== undefined) {
    refuse("Only a settled omo run view with no active child workspaces can be published.")
  }
  const integratedIds = children.filter((child) => child.phase === "integrated").map((child) => child.workspace_id)
  if (integratedIds.length > 0) {
    await verifyPredecessors(store, run, integratedIds)
  }
  if (!run.completed) {
    if (children.length === 0) {
      refuse("Only a settled omo run view can be published.")
    }
    if (run.expectedChildren !== undefined && children.length < run.expectedChildren) {
      refuse("The omo run view still has remaining expected children and is not settled.")
    }
  }
  return { kind: "run", view: loaded.view, runId, state: run.state }
}

/** Publication admits a settled omo workspace draft or settled omo run view whose graph still matches its receipt. */
export async function requireOwnedGitDraft(
  client: AtomicClient,
  call: AtomicCallOptions & { readonly home: string; readonly view: string; readonly ownerProbe: OwnerProbe },
): Promise<OwnedGitDraft> {
  const { cwd: repository, home, view } = call
  if (runViewId.safeParse(view).success) {
    const store = await openWorkspaceStore(await workspaceRoots({ home, repository }))
    return requireOwnedRunDraft(client, store, view)
  }
  if (!workspaceId.safeParse(view).success) refuse("The view is not an omo workspace or run draft.")
  const store = await openWorkspaceStore(await workspaceRoots({ home, repository }))
  let descriptor: AtomicWorkspaceDescriptor
  try {
    descriptor = await store.load(view)
  } catch (error) {
    if (absent(error)) refuse("The view is not a registered omo workspace draft in this repository.")
    throw error
  }
  const receipt = descriptor.stopped_source
  if (
    descriptor.pending_adoption !== undefined ||
    !descriptor.lifecycle_ended ||
    (descriptor.phase !== "stopped" && descriptor.phase !== "reviewing") ||
    receipt === undefined
  ) {
    refuse("Only a settled omo workspace draft can be published.")
  }
  const liveness = await workspaceOwner(descriptor, call.ownerProbe)
  if (
    liveness !== "dead" &&
    !(liveness === "live" && descriptor.owner.host.pid === process.pid && descriptor.owner.child === undefined)
  ) {
    refuse("Workspace ownership or liveness is not verified.")
  }
  const status = await verifiedSandbox(client, descriptor)
  const graph = await viewSnapshot(client, repository, view, receipt)
  if (
    !status.clean ||
    status.entries.length !== 0 ||
    status.state !== graph.state ||
    graph.state !== receipt.state ||
    !sameSet(graph.hashes, receipt.hashes)
  ) {
    refuse("The draft changed after it was settled.")
  }
  return { kind: "workspace", descriptor }
}
