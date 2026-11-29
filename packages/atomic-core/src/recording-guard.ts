import type { AtomicClient } from "./client"
import { resolveAtomicWorkspaceCheckout } from "./workspace-owner"
import { verifyChildDeletions } from "./workspace-snapshot"
import { createAtomicMutationLock } from "./mutation-lock"
import type { AtomicRecordingLock } from "./recording"
import { workspaceRoots, workspaceError } from "./workspace-paths"
import { openWorkspaceStore } from "./workspace-store"
export async function createAtomicRecordingGuard(input: {
  readonly client: AtomicClient
  readonly home: string
  readonly repository: string
}) {
  const store = await openWorkspaceStore(await workspaceRoots(input))
  const acquire = await createAtomicMutationLock(input)
  async function verifyNoInterruptedInsert(recoveringId?: string) {
    for (const id of await store.ids()) {
      if (id !== recoveringId && (await store.load(id)).phase === "promoting") {
        throw workspaceError(
          "operation_indeterminate",
          "repository lock",
          "A previous repository insertion has no receipt; reconcile it before admitting another writer.",
        )
      }
    }
  }
  const recordingLock: AtomicRecordingLock = async (request) => {
    const release = await acquire(request)
    try {
      await verifyNoInterruptedInsert()
      if (
        request.checkout !== input.repository &&
        (request.recordingVerb === "stop" || request.recordingVerb === "session-end")
      ) {
        const descriptor = await resolveAtomicWorkspaceCheckout({
          client: input.client,
          home: input.home,
          checkout: request.checkout,
        })
        if (!descriptor)
          throw workspaceError("ownership_mismatch", "child settle", "Child no longer owns its recording checkout.")
        await verifyChildDeletions(input.client, descriptor)
      }
      return release
    } catch (error) {
      release()
      throw error
    }
  }
  return { store, acquire, verifyNoInterruptedInsert, recordingLock }
}
