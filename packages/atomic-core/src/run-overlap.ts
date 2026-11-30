import { randomUUID } from "node:crypto"
import { mkdir, rm } from "node:fs/promises"
import { join } from "node:path"
import type { AtomicClient } from "./client"
import { workspaceCommands } from "./client-workspace"
import type { AtomicWorkspaceDescriptor } from "./workspace-descriptor"
import { AtomicError } from "./errors"
import { fileProjection, sameSet, viewSnapshot } from "./workspace-snapshot"
import type { loadRunView } from "./run-view"
import type { WorkspaceStore } from "./workspace-store"
import { RunMergeConflict } from "./run-materialization"
// Atomic 0.22.1 can exit zero and materialize order markers even without --allow-conflicts.
// A conflict keeps the fork for the remediation brief; every other outcome removes it, and
// Atomic refuses to delete a view a working copy still selects, so the checkout is released first,
// forcibly, because a fork that failed before rematerialization still holds unrecorded changes.
export async function previewOverlap(
  client: AtomicClient,
  store: WorkspaceStore,
  item: AtomicWorkspaceDescriptor,
  target: Awaited<ReturnType<typeof loadRunView>>,
  hashes: readonly string[],
) {
  const commands = client[workspaceCommands],
    view = "omo-remediate-" + randomUUID(),
    base = join(store.roots.sandboxes, view),
    cwd = join(base, "tree")
  let created = false,
    keep = false,
    primaryError: unknown
  try {
    await mkdir(base, { mode: 0o700 })
    await commands.sandboxCreate({ cwd: item.repository_root, view, source: target.view, destination: cwd })
    created = true
    await verifyFork()
  } catch (error) {
    primaryError = error
    keep = error instanceof RunMergeConflict && error.checkout === cwd
    throw error
  } finally {
    if (!keep) {
      let cleanupError: unknown
      const runCleanup = async (step: () => Promise<unknown>) => {
        try {
          await step()
        } catch (error) {
          cleanupError ??= error
        }
      }
      if (created) {
        await runCleanup(() => commands.discardSandboxView({ cwd, view: target.view }))
        await runCleanup(() => commands.viewDelete({ cwd: item.repository_root, view }))
      }
      await runCleanup(() => rm(base, { recursive: true, force: true }))
      if (primaryError === undefined && cleanupError !== undefined) throw cleanupError
    }
  }
  async function verifyFork() {
    const graph = await viewSnapshot(client, item.repository_root, view, target.run)
    if (graph.state !== target.run.state || !sameSet(graph.hashes, target.run.hashes))
      throw new AtomicError("ownership_mismatch", { operation: "remediation fork", sideEffectsPossible: false })
    await commands.rematerializeNewSandbox({ cwd, view, lead: target.run.lead })
    const status = await client.status({ cwd }),
      files = await fileProjection(
        cwd,
        target.run.files.map(([name]) => name),
      )
    for (const [name, bytes] of target.run.files)
      if (files.get(name) !== bytes) throw new RunMergeConflict("materialization", name, cwd)
    if (
      status.view !== view ||
      status.repository_root !== cwd ||
      status.state !== graph.state ||
      !status.clean ||
      status.entries.length
    )
      throw new AtomicError("ownership_mismatch", { operation: "remediation checkout", sideEffectsPossible: false })
    await commands.insertRemediation({ cwd, view, hashes })
    const [conflict] = await commands.conflicts({ cwd })
    if (conflict) throw new RunMergeConflict("conflict", conflict.replace(/:\d+:[^:]+$/, ""), cwd, conflict)
    const after = await client.status({ cwd })
    if (!after.clean || after.entries.length)
      throw new RunMergeConflict("materialization", after.entries[0]?.path ?? item.view, cwd)
  }
}
