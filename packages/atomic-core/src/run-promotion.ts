import type { AtomicClient } from "./client"
import { workspaceCommands } from "./client-workspace"
import type { AtomicPublicationReport, AtomicTriageReview } from "./contracts"
import { AtomicError } from "./errors"
import { type AtomicTriageSummary, promotionVerdict, summarizeTriageReview, triageBlocker } from "./promotion"
import { loadRunView, verifyPredecessors } from "./run-view"
import { fileProjection, sameSet, viewSnapshot } from "./workspace-snapshot"
import { workspaceError } from "./workspace-paths"
import { writeDurable, type WorkspaceStore } from "./workspace-store"

export type RunCompletion = {
  readonly runId: string
  readonly sessionId: string
  readonly workspaces: readonly string[]
  readonly explicit?: boolean
  readonly onPublicationBlocked?: (violations: AtomicPublicationReport["results"]) => void
}

export type RunPromotionStatus = "manual" | "review_required" | "promoted" | "indeterminate"

export type RunPromotionResult =
  | { readonly status: "manual" | "promoted" | "indeterminate" }
  | {
      readonly status: "review_required"
      readonly reason?: "publication_blocked" | "triage_blocked"
      readonly violations?: AtomicPublicationReport["results"]
      readonly report?: AtomicPublicationReport
      readonly review?: AtomicTriageReview
      readonly triage_code?: string
      readonly triage_review_target?: string
      readonly triage?: AtomicTriageSummary
    }

export async function finishRunViewDetailed(
  client: AtomicClient,
  store: WorkspaceStore,
  input: RunCompletion,
): Promise<RunPromotionResult> {
  const { view, run, file, cwd: runCwd } = await loadRunView(client, store, input.runId)
  if (run.owner !== input.sessionId)
    throw workspaceError("ownership_mismatch", "run completion", "The lead does not own the run.")
  await verifyPredecessors(store, run, input.workspaces)
  if (!input.explicit && run.promotion !== "on_success") return { status: "manual" }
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
  if (run.settling) {
    if (run.settling === run.state && (await verified())) {
      if (!run.completed) await writeDurable(file, { ...run, completed: true })
      return { status: "promoted" }
    }
    return { status: "indeterminate" }
  }
  const target = await lead()
  if (!target || target.state !== run.fork || !target.hashes.every((h) => run.hashes.includes(h)))
    return { status: "review_required" }
  const candidates = run.hashes.filter((h) => !target.hashes.includes(h)).reverse()
  const expected = new Set<string>()
  for (const id of input.workspaces)
    for (const hash of (await store.load(id)).lifecycle_receipt?.change_hashes ?? []) expected.add(hash)
  if (!sameSet(candidates, [...expected])) return { status: "review_required" }
  if (!candidates.length) {
    if (!run.completed) await writeDurable(file, { ...run, completed: true, publication_violations: undefined })
    return { status: "promoted" }
  }
  const transfer = { cwd, view, target: run.lead }
  const evaluateTriage = async (): Promise<
    | { readonly approved: true }
    | { readonly approved: false; readonly result: Extract<RunPromotionResult, { status: "review_required" }> }
  > => {
    const review = await client.triageReview({ cwd, view, into: run.lead })
    if (promotionVerdict(review, { view, target_view: run.lead }, run.state, candidates) === "approved") {
      return { approved: true }
    }
    return {
      approved: false,
      result: {
        status: "review_required",
        reason: "triage_blocked",
        review,
        ...triageBlocker(review),
        triage: summarizeTriageReview(review),
      },
    }
  }
  const initialTriage = await evaluateTriage()
  if (!initialTriage.approved) return initialTriage.result
  if (!(await commands.exactInsertSupported({ cwd }))) return { status: "review_required" }
  const publication = await client.queryValidatePublication({ cwd: runCwd })
  if (!publication.conforms) {
    await writeDurable(file, { ...run, publication_violations: publication.results })
    input.onPublicationBlocked?.(publication.results)
    return {
      status: "review_required",
      reason: "publication_blocked",
      violations: publication.results,
      report: publication,
    }
  }
  await commands.insertPreview(transfer)
  await loadRunView(client, store, input.runId)
  if ((await lead())?.state !== target.state) return { status: "review_required" }
  const finalTriage = await evaluateTriage()
  if (!finalTriage.approved) return finalTriage.result
  const cleanRun = { ...run, publication_violations: undefined }
  await writeDurable(file, { ...cleanRun, settling: run.state })
  try {
    await commands.insertReviewed({ ...transfer, exact: true, hashes: candidates })
  } catch (error) {
    if (error instanceof AtomicError && !error.sideEffectsPossible) {
      await writeDurable(file, cleanRun)
    }
    throw error
  }
  await loadRunView(client, store, input.runId)
  if (await verified()) {
    await writeDurable(file, { ...cleanRun, settling: run.state, completed: true })
    return { status: "promoted" }
  }
  return { status: "indeterminate" }
}
