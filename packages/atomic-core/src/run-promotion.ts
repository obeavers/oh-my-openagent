import type { AtomicClient } from "./client"
import { workspaceCommands } from "./client-workspace"
import { hasAtomicPublicationShapes } from "./publication-policy"
import { promotionVerdict } from "./promotion"
import { loadRunView, verifyPredecessors } from "./run-view"
import { fileProjection, sameSet, viewSnapshot } from "./workspace-snapshot"
import { workspaceError } from "./workspace-paths"
import { writeDurable, type WorkspaceStore } from "./workspace-store"

export type RunCompletion = {
  readonly runId: string
  readonly sessionId: string
  readonly workspaces: readonly string[]
}

export async function finishRunView(client: AtomicClient, store: WorkspaceStore, input: RunCompletion) {
  const { view, run, file, cwd: runCwd } = await loadRunView(client, store, input.runId)
  if (run.owner !== input.sessionId)
    throw workspaceError("ownership_mismatch", "run completion", "The lead does not own the run.")
  await verifyPredecessors(store, run, input.workspaces)
  if (run.promotion !== "on_success") return "manual" as const
  const cwd = store.roots.repository
  const commands = client[workspaceCommands]
  const lead = async () => {
    const status = await client.status({ cwd })
    if (
      !status.clean ||
      status.entries.length ||
      status.view !== run.lead ||
      status.repository_root !== cwd ||
      (await commands.conflicts({ cwd })).length
    )
      return undefined
    const graph = await viewSnapshot(client, cwd, run.lead)
    return graph.state === status.state ? graph : undefined
  }
  const verified = async () => {
    const landed = await lead()
    if (!landed || !sameSet(landed.hashes, run.hashes)) return false
    const files = await fileProjection(
      cwd,
      run.files.map(([p]) => p),
    )
    return run.files.every(([p, digest]) => files.get(p) === digest)
  }
  // Once an insert might have happened, recovery only verifies. It never submits a second insert.
  if (run.settling)
    return run.settling === run.state && (await verified()) ? ("promoted" as const) : ("indeterminate" as const)
  const target = await lead()
  if (!target || target.state !== run.fork || !target.hashes.every((h) => run.hashes.includes(h)))
    return "review_required" as const
  const candidates = run.hashes.filter((h) => !target.hashes.includes(h)).reverse()
  const expected = new Set<string>()
  for (const id of input.workspaces)
    for (const hash of (await store.load(id)).lifecycle_receipt?.change_hashes ?? []) expected.add(hash)
  if (!sameSet(candidates, [...expected])) return "review_required" as const
  if (!candidates.length) return "promoted" as const
  const transfer = { cwd, view, target: run.lead }
  const approved = async () =>
    promotionVerdict(
      await client.triageReview({ cwd, view, into: run.lead }),
      { view, target_view: run.lead },
      run.state,
      candidates,
    ) === "approved"
  if (!(await approved()) || !(await commands.exactInsertSupported({ cwd }))) return "review_required" as const
  if (await hasAtomicPublicationShapes(cwd)) {
    const publication = await client.queryValidatePublication({ cwd: runCwd })
    if (!publication.conforms) return "review_required" as const
  }
  await commands.insertPreview(transfer)
  await loadRunView(client, store, input.runId)
  if ((await lead())?.state !== target.state || !(await approved())) return "review_required" as const
  await writeDurable(file, { ...run, settling: run.state })
  await commands.insertReviewed({ ...transfer, exact: true, hashes: candidates })
  await loadRunView(client, store, input.runId)
  return (await verified()) ? ("promoted" as const) : ("indeterminate" as const)
}
