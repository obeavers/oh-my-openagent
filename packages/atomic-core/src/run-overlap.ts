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
  await mkdir(base, { mode: 0o700 })
  await commands.sandboxCreate({ cwd: item.repository_root, view, source: target.view, destination: cwd })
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
  await commands.releaseSandboxView({ cwd, view: target.view })
  await commands.viewDelete({ cwd: item.repository_root, view })
  await rm(base, { recursive: true })
}
