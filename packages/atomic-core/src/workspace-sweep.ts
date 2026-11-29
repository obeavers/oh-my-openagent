import type { OwnerProbe } from "@oh-my-opencode/isolation-core/owner"
import { randomUUID } from "node:crypto"
import { rm } from "node:fs/promises"
import type { AtomicClient } from "./client"
import { workspaceCommands } from "./client-workspace"
import type { AtomicWorkspaceDescriptor } from "./workspace-descriptor"
import { workspaceLifecycle } from "./workspace-lifecycle"
import { verifiedSandbox, workspaceOwner } from "./workspace-owner"
import { directory, workspaceError } from "./workspace-paths"
import { sameSet, viewSnapshot } from "./workspace-snapshot"
import type { WorkspaceStore } from "./workspace-store"

export type AtomicCleanupResult =
  | { readonly kind: "cleaned"; readonly descriptor: AtomicWorkspaceDescriptor }
  | { readonly kind: "retained"; readonly workspaceId: string; readonly reason: string }

export async function sweepWorkspace(
  context: {
    readonly client: AtomicClient
    readonly store: WorkspaceStore
    readonly ownerProbe: OwnerProbe
  },
  workspaceId: string,
  explicit: boolean,
): Promise<AtomicCleanupResult> {
  const { client, store, ownerProbe } = context
  const retain = (reason: string): AtomicCleanupResult => ({ kind: "retained", workspaceId, reason })
  try {
    const descriptor = await store.load(workspaceId)
    if (descriptor.pending_adoption !== undefined) return retain("adoption_not_finalized")
    if (descriptor.phase === "cleaned") return { kind: "cleaned", descriptor }
    if (descriptor.phase === "indeterminate" || descriptor.phase === "promoting" || descriptor.phase === "reviewing") {
      return retain("unresolved_promotion")
    }
    for (const id of await store.ids()) {
      if (id !== workspaceId && (await store.load(id)).phase === "promoting")
        return retain("interrupted_repository_insert")
    }
    const ownsStoppedChild =
      explicit &&
      descriptor.owner.host.pid === process.pid &&
      descriptor.owner.child === undefined &&
      descriptor.lifecycle_ended
    const owner = await workspaceOwner(descriptor, ownerProbe)
    if (owner !== "dead" && !(owner === "live" && ownsStoppedChild)) return retain(`owner_${owner}`)
    if (
      (await workspaceLifecycle(client, descriptor)) !== undefined ||
      (!descriptor.lifecycle_ended &&
        descriptor.phase !== "allocating" &&
        descriptor.phase !== "created" &&
        descriptor.phase !== "cleanup_pending")
    ) {
      return retain("lifecycle_not_ended")
    }
    const cwd = descriptor.repository_root
    const resume = descriptor.phase === "cleanup_pending"
    if (
      resume &&
      (descriptor.cleanup_proof === undefined || descriptor.cleanup_proof.target !== descriptor.target_view)
    ) {
      return retain("cleanup_proof_missing")
    }
    if (descriptor.lifecycle_run_id !== undefined && !descriptor.lifecycle_ended) return retain("lifecycle_not_ended")
    const treeExists = await directory(descriptor.sandbox_dir)
    if (!treeExists && !resume) return retain("verified_tree_missing")
    const listing = await client.viewList({ cwd })
    if (listing.repository_root !== cwd || listing.current_view === descriptor.view)
      return retain("view_ownership_unverified")
    const member = listing.views.find((item) => item.name === descriptor.view)
    if (member === undefined) {
      if (resume && !treeExists) {
        return { kind: "cleaned", descriptor: await store.save({ ...descriptor, phase: "cleaned" }) }
      }
      return retain("view_missing")
    }
    if (member.parent !== descriptor.source_view) return retain("view_ownership_unverified")
    const source = await viewSnapshot(client, cwd, descriptor.view)
    if (source.state !== member.state || (resume && source.state !== descriptor.cleanup_proof?.state)) {
      return retain("view_changed")
    }
    const target = await viewSnapshot(client, cwd, descriptor.target_view)
    if ((descriptor.integrated_generation ?? descriptor.promoted_generation) !== source.state) {
      if (source.state !== descriptor.base_state) return retain("unpromoted_changes")
    } else {
      const targetHashes = new Set(target.hashes)
      if (source.hashes.some((hash) => !targetHashes.has(hash))) return retain("unpromoted_changes")
    }
    let released = false
    if (treeExists) {
      const status = await client.status({ cwd: descriptor.sandbox_dir })
      released = resume && status.view === descriptor.target_view
      const verified = await verifiedSandbox(client, descriptor, released ? descriptor.target_view : descriptor.view)
      if (
        !verified.clean ||
        verified.entries.length !== 0 ||
        verified.state !== (released ? target.state : source.state)
      ) {
        return retain("unrecorded_changes")
      }
    }
    const pending = resume
      ? descriptor
      : await store.save({
          ...descriptor,
          phase: "cleanup_pending",
          operation_id: randomUUID(),
          cleanup_proof: { state: source.state, target: descriptor.target_view },
        })
    // Atomic 0.22.1 retains the working-copy registration after rm. Release its
    // selection only after proving and journaling that this sandbox is disposable.
    if (treeExists) {
      if (!released)
        await client[workspaceCommands].releaseSandboxView({ cwd: pending.sandbox_dir, view: pending.target_view })
      const current = await store.load(workspaceId)
      const ownerNow = await workspaceOwner(current, ownerProbe)
      if (ownerNow !== "dead" && !(ownerNow === "live" && ownsStoppedChild)) return retain(`owner_${ownerNow}`)
      if (current.operation_id !== pending.operation_id || (await workspaceLifecycle(client, current)) !== undefined) {
        return retain("cleanup_proof_changed")
      }
      const clean = await verifiedSandbox(client, current, current.target_view)
      const currentSource = await viewSnapshot(client, cwd, current.view)
      const currentTarget = await viewSnapshot(client, cwd, current.target_view)
      if (
        !clean.clean ||
        clean.entries.length !== 0 ||
        clean.state !== currentTarget.state ||
        currentSource.state !== source.state ||
        currentTarget.state !== target.state ||
        !sameSet(currentSource.hashes, source.hashes) ||
        !sameSet(currentTarget.hashes, target.hashes)
      ) {
        return retain("cleanup_proof_changed")
      }
      await rm(pending.sandbox_dir, { recursive: true })
    }
    await client[workspaceCommands].viewDelete({ cwd, view: pending.view })
    const after = await client.viewList({ cwd })
    if (after.repository_root !== cwd || after.views.some((view) => view.name === pending.view)) {
      throw workspaceError("cleanup_incomplete", "view delete", "Atomic did not confirm deletion of its owned view.")
    }
    return { kind: "cleaned", descriptor: await store.save({ ...pending, phase: "cleaned" }) }
  } catch (error) {
    if (error instanceof Error)
      return retain("code" in error && typeof error.code === "string" ? error.code : error.name)
    throw error
  }
}
