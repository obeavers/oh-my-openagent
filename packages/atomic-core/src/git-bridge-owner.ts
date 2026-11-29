import type { OwnerProbe } from "@oh-my-opencode/isolation-core/owner"
import type { AtomicClient } from "./client"
import type { AtomicCallOptions } from "./client-runner"
import { type AtomicWorkspaceDescriptor, workspaceId } from "./workspace-descriptor"
import { verifiedSandbox, workspaceOwner } from "./workspace-owner"
import { absent, workspaceError, workspaceRoots } from "./workspace-paths"
import { sameSet, viewSnapshot } from "./workspace-snapshot"
import { openWorkspaceStore } from "./workspace-store"

const OPERATION = "git shim publish"

function refuse(message: string): never {
  throw workspaceError("ownership_mismatch", OPERATION, message)
}

/** Publication admits exactly what promotion admits: a settled omo workspace draft whose graph still matches its stop receipt. */
export async function requireOwnedGitDraft(
  client: AtomicClient,
  call: AtomicCallOptions & { readonly home: string; readonly view: string; readonly ownerProbe: OwnerProbe },
): Promise<AtomicWorkspaceDescriptor> {
  const { cwd: repository, home, view } = call
  if (!workspaceId.safeParse(view).success) refuse("The view is not an omo workspace draft.")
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
  return descriptor
}
