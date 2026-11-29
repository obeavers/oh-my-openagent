import { createAtomicMutationLock } from "./mutation-lock"
import type { AtomicRecordingLock } from "./recording"
import { workspaceRoots, workspaceError } from "./workspace-paths"
import { openWorkspaceStore } from "./workspace-store"
export async function createAtomicRecordingGuard(input: { readonly home: string; readonly repository: string }) {
  const store = await openWorkspaceStore(await workspaceRoots(input))
  const acquire = await createAtomicMutationLock(input)
  async function verifyNoInterruptedInsert() {
    for (const id of await store.ids()) {
      if ((await store.load(id)).phase === "promoting") {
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
      return release
    } catch (error) {
      release()
      throw error
    }
  }
  return { store, acquire, verifyNoInterruptedInsert, recordingLock }
}
