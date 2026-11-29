import type { AtomicClient } from "./client"
import { createAtomicMutationLock } from "./mutation-lock"
import type { AtomicRecordingLock } from "./recording"
import { integrateRunChild } from "./run-integration"
import { resolveAtomicWorkspaceCheckout } from "./workspace-owner"
import { workspaceRoots, workspaceError } from "./workspace-paths"
import { verifyChildDeletions } from "./workspace-snapshot"
import { openWorkspaceStore } from "./workspace-store"
export async function createAtomicRecordingGuard(input: {
  readonly client: AtomicClient
  readonly home: string
  readonly repository: string
  readonly sandboxRoot?: string
}) {
  const { client, home, repository, sandboxRoot } = input
  const roots = { home, repository, sandboxRoot }
  const store = await openWorkspaceStore(await workspaceRoots(roots))
  const acquire = await createAtomicMutationLock(roots)
  async function verifyNoInterruptedInsert(recoveringId?: string) {
    for (const id of await store.ids()) {
      if (id === recoveringId) continue
      const item = await store.load(id)
      if (item.phase !== "promoting") continue
      // A direct integration left its run state hash and is reconciled here; a queued one belongs to the broker queue.
      if (item.run_id && typeof item.integration_before === "string") {
        await integrateRunChild(client, store, item)
        continue
      }
      throw workspaceError(
        "operation_indeterminate",
        "repository lock",
        "A previous repository insertion has no receipt; reconcile it before admitting another writer.",
      )
    }
  }
  const recordingLock: AtomicRecordingLock = async (request) => {
    const release = await acquire(request)
    try {
      await verifyNoInterruptedInsert()
      if (
        request.checkout !== repository &&
        (request.recordingVerb === "stop" || request.recordingVerb === "session-end")
      ) {
        const descriptor = await resolveAtomicWorkspaceCheckout({
          client,
          home,
          checkout: request.checkout,
          sandboxRoot,
        })
        if (!descriptor)
          throw workspaceError("ownership_mismatch", "child settle", "Child no longer owns its recording checkout.")
        await verifyChildDeletions(client, descriptor)
      }
      return release
    } catch (error) {
      release()
      throw error
    }
  }
  return { store, acquire, verifyNoInterruptedInsert, recordingLock }
}
