import type { AtomicClient } from "./client"
import { workspaceCommands } from "./client-workspace"
import type { AtomicWorkspaceDescriptor } from "./workspace-descriptor"
import { verifiedSandbox } from "./workspace-owner"
import { workspaceError } from "./workspace-paths"
import { fileProjection, reviewedPaths, sameSet, sourceFilesVerified, viewSnapshot } from "./workspace-snapshot"
import { writeDurable, type WorkspaceStore } from "./workspace-store"
import { loadRunView, readOwnedRun } from "./run-view"
import { RunMergeConflict } from "./run-materialization"
import { previewOverlap } from "./run-overlap"
function refuse(message: string): never {
  throw workspaceError("ownership_mismatch", "run integration", message)
}
export async function integrateRunChild(
  client: AtomicClient,
  store: WorkspaceStore,
  item: AtomicWorkspaceDescriptor,
  queued = false,
) {
  const receipt = item.lifecycle_receipt
  const source = item.stopped_source
  if (
    !item.run_id ||
    !item.lifecycle_ended ||
    (item.phase !== "stopped" && !(queued && item.phase === "promoting" && item.integration_before)) ||
    !receipt ||
    !source
  )
    refuse("Run integration requires a settled child receipt.")
  const recovering = queued && item.phase === "promoting" && item.integration_before
  const owned = recovering
    ? await readOwnedRun(client, store, item.run_id)
    : await loadRunView(client, store, item.run_id)
  const target = recovering ? { ...owned, run: { ...owned.run, ...recovering } } : owned
  if (item.target_view !== target.view || item.source_view !== target.view || item.work_item !== target.run.intent)
    refuse("Child belongs to a different run.")
  const cwd = item.repository_root
  const commands = client[workspaceCommands]
  const graph = await viewSnapshot(client, cwd, item.view, source)
  const status = await verifiedSandbox(client, item)
  const hashes = graph.hashes.filter((h) => !target.run.hashes.includes(h)).reverse()
  const targetOnly = target.run.hashes.filter((h) => !source.hashes.includes(h))
  const siblingPaths = new Set(await reviewedPaths(client, cwd, targetOnly))
  const baseline = new Map<string, string>()
  for (const previous of target.run.history)
    if (previous.hashes.some((h) => targetOnly.includes(h)))
      for (const [path, value] of previous.before) if (!baseline.has(path)) baseline.set(path, value)
  const verifiedSource = { ...source, files: [...baseline, ...source.files] }
  const files = await fileProjection(
    item.sandbox_dir,
    verifiedSource.files.map(([path]) => path),
  )
  if (
    graph.state !== source.state ||
    status.state !== source.state ||
    !sourceFilesVerified({ status, receipt: verifiedSource, files, targetPaths: siblingPaths }) ||
    !sameSet(graph.hashes, source.hashes) ||
    !sameSet(hashes, receipt.change_hashes) ||
    (hashes.length > 0 && !receipt.views.includes(item.view)) ||
    !sameSet(hashes, [...new Set(receipt.sessions.flatMap((session) => session.change_hashes))]) ||
    receipt.views.some((v) => v !== item.view) ||
    receipt.sessions.some((s) => s.view !== item.view) ||
    source.files.some(([path, value]) => files.get(path) !== value) ||
    (await commands.conflicts({ cwd: target.cwd })).length
  )
    refuse("Source, lifecycle or target evidence changed before insertion.")
  // A crash after this durable marker requires reconciliation, not a retry against an unknown graph.
  const priorFiles = recovering
    ? recovering.priorFiles
    : [
        ...(await fileProjection(
          target.cwd,
          source.files.map(([p]) => p),
        )),
      ]
  if (!recovering) {
    if (queued && hashes.length && source.files.some(([name]) => siblingPaths.has(name)))
      await previewOverlap(client, store, item, target, hashes)
    await store.save({
      ...item,
      phase: "promoting",
      ...(queued
        ? {
            integration_before: {
              priorFiles,
              state: target.run.state,
              hashes: target.run.hashes,
              files: target.run.files,
            },
          }
        : {}),
    })
    if (hashes.length)
      await commands.insertReviewed({ cwd: target.cwd, target: target.view, view: item.view, exact: true, hashes })
  }
  const after = await viewSnapshot(client, cwd, target.view)
  if (
    !sameSet(after.hashes, [...target.run.hashes, ...hashes]) ||
    (await commands.conflicts({ cwd: target.cwd })).length
  )
    throw workspaceError("operation_indeterminate", "run integration", "Exact insertion could not be verified.", true)
  const paths = [...new Set([...target.run.files, ...source.files].map(([p]) => p))]
  const projected = await fileProjection(target.cwd, paths)
  const unchanged = new Map(target.run.files)
  for (const [path, value] of source.files) {
    unchanged.delete(path)
    if (!siblingPaths.has(path) && projected.get(path) !== value && queued)
      throw new RunMergeConflict("materialization", path)
    if (!siblingPaths.has(path) && projected.get(path) !== value)
      throw workspaceError(
        "operation_indeterminate",
        "run integration",
        "Run checkout lost child content after insertion.",
        true,
      )
  }
  const lost = [...unchanged].find(([path, value]) => projected.get(path) !== value)
  if (lost && queued) throw new RunMergeConflict("materialization", lost[0])
  if (lost)
    throw workspaceError(
      "operation_indeterminate",
      "run integration",
      "Insertion changed an unrelated predecessor path.",
      true,
    )
  const history = owned.run.history.filter((entry) => !entry.hashes.some((hash) => hashes.includes(hash)))
  const next = { ...target.run, ...after, history: [...history, { hashes, before: priorFiles }], files: [...projected] }
  const afterStatus = await client.status({ cwd: target.cwd })
  if (
    !afterStatus.clean ||
    afterStatus.entries.length ||
    afterStatus.state !== after.state ||
    afterStatus.view !== target.view ||
    afterStatus.repository_root !== target.cwd
  )
    throw workspaceError("operation_indeterminate", "run integration", "Integrated run checkout is not clean.", true)
  await writeDurable(target.file, next)
  return store.save({ ...item, phase: "integrated", integration_before: undefined, integrated_generation: graph.state })
}
