import { basename } from "node:path"
import { resolveInheritedExtensionList, type InheritedExtensions } from "../runners/rpc/parent-extensions"
import { ATOMIC_EXTENSION_BUNDLE_NAME, resolveSiblingAtomicExtension } from "../runners/rpc/spawn"
import { resolveMemberExtensionEntryPath } from "../team/member-extension"
import { WORKPOOL_STATE_DIR_ENV, WORKPOOL_TASK_ID_ENV } from "../team/member-extension/identity"

const EXCLUDED_WORKER_EXTENSIONS = new Set(["omo.js", "omo-task.js", "omo-member.js"])

export async function workpoolProcessLaunch(stateDir: string, taskId: string, inherited?: InheritedExtensions) {
  // Keep explicit provider extensions and standalone omo-atomic.js, but never load the parent scheduler in the worker.
  const inheritedList = await resolveInheritedExtensionList(inherited)
  const dropped: string[] = []
  const extensions = inheritedList.filter((entry) => {
    if (EXCLUDED_WORKER_EXTENSIONS.has(basename(entry))) {
      dropped.push(entry)
      return false
    }
    return true
  })
  const hasAtomic = extensions.some((entry) => basename(entry) === ATOMIC_EXTENSION_BUNDLE_NAME)
  const atomicExtension = hasAtomic ? undefined : resolveSiblingAtomicExtension(dropped)
  return {
    extensions: [
      ...extensions,
      ...(atomicExtension === undefined ? [] : [atomicExtension]),
      resolveMemberExtensionEntryPath(),
    ],
    memberEnv: {
      [WORKPOOL_STATE_DIR_ENV]: stateDir,
      [WORKPOOL_TASK_ID_ENV]: taskId,
    },
  }
}
