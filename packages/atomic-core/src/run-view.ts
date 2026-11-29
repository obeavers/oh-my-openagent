import { basename, dirname, join } from "node:path"
import { mkdir } from "node:fs/promises"
import * as z from "zod"
import type { AtomicClient } from "./client"
import { workspaceCommands } from "./client-workspace"
import { atomicHash, type AtomicWorkspaceDescriptor } from "./workspace-descriptor"
import { verifiedSandbox } from "./workspace-owner"
import { directory, workspaceError, workspaceRoots } from "./workspace-paths"
import { fileProjection, reviewedPaths, sameSet, sourceFilesVerified, viewSnapshot } from "./workspace-snapshot"
import { readWorkspaceFile, writeDurable, type WorkspaceStore } from "./workspace-store"

const Run = z.object({
  id: z.string(),
  owner: z.string(),
  intent: z.string(),
  lead: z.string(),
  state: atomicHash,
  hashes: z.array(atomicHash),
  files: z.array(z.tuple([z.string(), z.string()])),
})
type Run = z.infer<typeof Run>
function refuse(message: string): never {
  throw workspaceError("ownership_mismatch", "run integration", message)
}
function paths(store: Pick<WorkspaceStore, "roots">, id: string) {
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(id)) refuse("Invalid run identifier.")
  const view = `omo-run-${id}`
  const base = join(store.roots.sandboxes, view)
  return { view, base, cwd: join(base, "tree"), file: join(base, "run.json") }
}
export async function ownsRunCheckout(input: { home: string; repository: string; checkout: string }) {
  const name = basename(dirname(input.checkout))
  if (!/^omo-run-[a-zA-Z0-9_-]{1,128}$/.test(name)) return false
  const id = name.slice("omo-run-".length)
  const path = paths({ roots: await workspaceRoots(input) }, id)
  if (input.checkout !== path.cwd || !(await directory(path.base)) || !(await directory(path.cwd))) return false
  const run = Run.parse(JSON.parse(await readWorkspaceFile(path.file)))
  const marker = z
    .object({ canonical: z.literal(input.repository), view: z.literal(path.view) })
    .safeParse(JSON.parse(await readWorkspaceFile(join(path.cwd, ".atomic-sandbox"))))
  return run.id === id && run.lead !== name && marker.success
}

export type RunBinding = { runId: string; sessionId: string; workItem: string; cwd: string }

export async function createRunView(client: AtomicClient, store: WorkspaceStore, input: RunBinding) {
  const path = paths(store, input.runId)
  const repo = store.roots.repository
  const lead = await client.status({ cwd: input.cwd })
  if (lead.repository_root !== repo || !lead.clean || lead.entries.length || lead.view === path.view)
    refuse("Run creation requires a clean lead checkout.")
  const listing = await client.viewList({ cwd: repo })
  if (listing.views.some((v) => v.name === path.view) || listing.current_view !== lead.view)
    refuse("The run name is occupied or the lead moved.")
  await mkdir(path.base, { mode: 0o700 })
  // --from creates a new draft and binds its own disposable checkout in a single native operation.
  await client[workspaceCommands].sandboxCreate({
    cwd: repo,
    view: path.view,
    source: lead.view,
    destination: path.cwd,
  })
  const graph = await viewSnapshot(client, repo, path.view)
  if (graph.state !== lead.state) refuse("Run draft did not inherit the lead.")
  await writeDurable(path.file, {
    id: input.runId,
    owner: input.sessionId,
    intent: input.workItem,
    lead: lead.view,
    ...graph,
    files: [],
  })
  await loadRunView(client, store, input.runId)
  return path.view
}

export async function loadRunView(client: AtomicClient, store: WorkspaceStore, id: string) {
  const path = paths(store, id)
  const repo = store.roots.repository
  if (!(await directory(path.base)) || !(await directory(path.cwd))) refuse("The owned run checkout is missing.")
  const run = Run.parse(JSON.parse(await readWorkspaceFile(path.file)))
  const marker = z
    .object({ canonical: z.string(), view: z.string() })
    .parse(JSON.parse(await readWorkspaceFile(join(path.cwd, ".atomic-sandbox"))))
  const listing = await client.viewList({ cwd: repo })
  const entry = listing.views.find((candidate) => candidate.name === path.view)
  if (
    run.id !== id ||
    marker.canonical !== repo ||
    marker.view !== path.view ||
    listing.current_view === path.view ||
    listing.repository_root !== repo ||
    entry?.scope !== "draft" ||
    entry.parent !== run.lead ||
    entry.state !== run.state
  )
    refuse("The integration target is not the registered OMO draft.")
  const graph = await viewSnapshot(client, repo, path.view, { ...run })
  const status = await client.status({ cwd: path.cwd })
  if (
    status.repository_root !== path.cwd ||
    status.view !== path.view ||
    status.state !== run.state ||
    !status.clean ||
    status.entries.length ||
    !sameSet(run.hashes, graph.hashes)
  )
    refuse("Run history or checkout drifted from its receipt.")
  await verifyProjection(path.cwd, run)
  return { ...path, run }
}

export async function verifyPredecessors(store: WorkspaceStore, run: Run, ids: readonly string[]) {
  const hashes = new Set(run.hashes),
    paths = new Map(run.files)
  for (const id of ids) {
    const child = await store.load(id)
    if (
      child.run_id !== run.id ||
      !child.stopped_source ||
      !child.lifecycle_receipt ||
      child.integrated_generation !== child.stopped_source.state ||
      !child.lifecycle_receipt.change_hashes.every((hash) => hashes.has(hash)) ||
      !child.stopped_source.files.every(([path]) => paths.has(path))
    )
      refuse("The run is missing a predecessor's integration receipt.")
  }
}

async function verifyProjection(cwd: string, run: Run) {
  const actual = await fileProjection(
    cwd,
    run.files.map(([name]) => name),
  )
  if (run.files.some(([path, value]) => actual.get(path) !== value))
    throw workspaceError(
      "promotion_conflict",
      "run materialization",
      "The checkout does not contain the integrated predecessor files.",
    )
}

export async function admitRunChild(client: AtomicClient, descriptor: AtomicWorkspaceDescriptor, run: Run) {
  const graph = await viewSnapshot(client, descriptor.repository_root, descriptor.view, run)
  if (graph.state !== run.state || !sameSet(graph.hashes, run.hashes)) refuse("Child is missing predecessor history.")
  let status = await verifiedSandbox(client, descriptor)
  const actual = await fileProjection(
    descriptor.sandbox_dir,
    run.files.map(([name]) => name),
  )
  if (!status.clean || status.entries.length || run.files.some(([path, value]) => actual.get(path) !== value)) {
    // G8: switch materializes the graph that --from only selected. Never switch the live canonical checkout.
    if (descriptor.phase !== "allocating" || descriptor.lifecycle_run_id || descriptor.owner.child)
      refuse("Cannot rematerialize an admitted child.")
    await client[workspaceCommands].rematerializeNewSandbox({
      cwd: descriptor.sandbox_dir,
      view: descriptor.view,
      lead: run.lead,
    })
    status = await verifiedSandbox(client, descriptor)
  }
  await verifyProjection(descriptor.sandbox_dir, run)
  return status
}

export async function integrateRunChild(client: AtomicClient, store: WorkspaceStore, item: AtomicWorkspaceDescriptor) {
  const receipt = item.lifecycle_receipt
  const source = item.stopped_source
  if (!item.run_id || !item.lifecycle_ended || item.phase !== "stopped" || !receipt || !source)
    refuse("Run integration requires a settled child receipt.")
  const target = await loadRunView(client, store, item.run_id)
  if (item.target_view !== target.view || item.source_view !== target.view || item.work_item !== target.run.intent)
    refuse("Child belongs to a different run.")
  const cwd = item.repository_root
  const commands = client[workspaceCommands]
  const graph = await viewSnapshot(client, cwd, item.view, source)
  const status = await verifiedSandbox(client, item)
  const hashes = graph.hashes.filter((h) => !target.run.hashes.includes(h)).reverse()
  const targetOnly = target.run.hashes.filter((h) => !source.hashes.includes(h))
  const siblingPaths = new Set(await reviewedPaths(client, cwd, targetOnly))
  const files = await fileProjection(
    item.sandbox_dir,
    source.files.map(([path]) => path),
  )
  if (
    graph.state !== source.state ||
    status.state !== source.state ||
    !sourceFilesVerified({ status, receipt: source, files, targetPaths: siblingPaths }) ||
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
  await store.save({ ...item, phase: "promoting" })
  if (hashes.length)
    await commands.insertReviewed({ cwd: target.cwd, target: target.view, view: item.view, exact: true, hashes })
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
    if (!siblingPaths.has(path) && projected.get(path) !== value)
      throw workspaceError(
        "operation_indeterminate",
        "run integration",
        "Run checkout lost child content after insertion.",
        true,
      )
  }
  if ([...unchanged].some(([path, value]) => projected.get(path) !== value))
    throw workspaceError(
      "operation_indeterminate",
      "run integration",
      "Insertion changed an unrelated predecessor path.",
      true,
    )
  const next = { ...target.run, ...after, files: [...projected] }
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
  return store.save({ ...item, phase: "integrated", integrated_generation: graph.state })
}
