import { RunMergeConflict } from "./run-materialization"
import { basename, dirname, join } from "node:path"
import { mkdir } from "node:fs/promises"
import * as z from "zod"
import type { AtomicClient } from "./client"
import { workspaceCommands } from "./client-workspace"
import { AtomicPublicationReportSchema } from "./contracts/query"
import { atomicHash, type AtomicWorkspaceDescriptor } from "./workspace-descriptor"
import { verifiedSandbox } from "./workspace-owner"
import { directory, workspaceError, workspaceRoots } from "./workspace-paths"
import { fileProjection, sameSet, viewSnapshot } from "./workspace-snapshot"
import { readWorkspaceFile, writeDurable, type WorkspaceStore } from "./workspace-store"

export const RunRecordSchema = z.object({
  id: z.string(),
  owner: z.string(),
  expectedChildren: z.number().int().positive().optional(),
  intent: z.string(),
  lead: z.string(),
  state: atomicHash,
  fork: atomicHash.optional(),
  promotion: z.enum(["manual", "on_success"]).optional(),
  settling: atomicHash.optional(),
  completed: z.boolean().optional(),
  publication_violations: AtomicPublicationReportSchema.shape.results.optional(),
  hashes: z.array(atomicHash),
  history: z
    .array(z.object({ hashes: z.array(atomicHash), before: z.array(z.tuple([z.string(), z.string()])) }))
    .default([]),
  files: z.array(z.tuple([z.string(), z.string()])),
})
const Run = RunRecordSchema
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
export async function ownsRunCheckout(input: {
  home: string
  repository: string
  checkout: string
  sandboxRoot?: string
}) {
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

export type RunBinding = {
  runId: string
  sessionId: string
  workItem: string
  cwd: string
  promotion?: "manual" | "on_success"
  expectedChildren?: number
}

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
    expectedChildren: input.expectedChildren,
    intent: input.workItem,
    lead: lead.view,
    ...(input.promotion ? { promotion: input.promotion } : {}),
    fork: lead.state,
    ...graph,
    files: [],
  })
  await loadRunView(client, store, input.runId)
  return path.view
}

export async function readOwnedRun(client: AtomicClient, store: WorkspaceStore, id: string) {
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
    entry.parent !== run.lead
  )
    refuse("The integration target is not the registered OMO draft.")
  return { ...path, run }
}
export async function loadRunView(client: AtomicClient, store: WorkspaceStore, id: string) {
  const path = await readOwnedRun(client, store, id)
  const { run } = path
  const graph = await viewSnapshot(client, store.roots.repository, path.view, { ...run })
  const status = await client.status({ cwd: path.cwd })
  await verifyProjection(path.cwd, run)
  if (
    status.repository_root !== path.cwd ||
    status.view !== path.view ||
    status.state !== run.state ||
    graph.state !== run.state ||
    !status.clean ||
    status.entries.length ||
    !sameSet(run.hashes, graph.hashes)
  )
    refuse("Run history or checkout drifted from its receipt.")
  return { ...path, run }
}

export async function verifyPredecessors(store: WorkspaceStore, run: Run, ids: readonly string[]) {
  const hashes = new Set(run.hashes),
    paths = new Map(run.files)
  for (const id of ids) {
    const child = await store.load(id)
    if (
      child.phase !== "integrated" ||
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
  const lost = run.files.find(([path, value]) => actual.get(path) !== value)
  if (lost) throw new RunMergeConflict("materialization", lost[0])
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
