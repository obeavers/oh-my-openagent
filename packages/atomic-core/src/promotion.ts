import { randomUUID } from "node:crypto"
import type { AtomicClient } from "./client"
import { workspaceCommands } from "./client-workspace"
import type { AtomicTriageReview } from "./contracts"
import { AtomicError } from "./errors"
import type { AtomicWorkspaceDescriptor } from "./workspace-descriptor"
import { workspaceError } from "./workspace-paths"
import { fileProjection, promotionSnapshot, reviewedPaths, sameSet } from "./workspace-snapshot"
import type { WorkspaceStore } from "./workspace-store"

export type AtomicPromotionResult =
  | { readonly kind: "promoted"; readonly descriptor: AtomicWorkspaceDescriptor }
  | { readonly kind: "blocked"; readonly descriptor: AtomicWorkspaceDescriptor; readonly review: AtomicTriageReview }

function verdict(
  review: AtomicTriageReview,
  descriptor: AtomicWorkspaceDescriptor,
  state: string,
  candidates: readonly string[],
) {
  return review.verdict === "ready" &&
    review.summary.findings_block === 0 &&
    !review.findings.some((finding) => finding.code === "ORPHAN_CHANGE" || finding.severity === "block") &&
    review.inputs.feature === descriptor.view &&
    review.inputs.target === descriptor.target_view &&
    review.inputs.view_merkle === state &&
    sameSet(review.inputs.candidate_changes, candidates) &&
    sameSet(
      review.changes.map((change) => change.id),
      candidates,
    ) &&
    review.summary.changes === candidates.length &&
    review.inputs.closure_additions.length === 0
    ? "approved"
    : "blocked"
}

function unchanged(
  before: Awaited<ReturnType<typeof promotionSnapshot>>,
  after: Awaited<ReturnType<typeof promotionSnapshot>>,
) {
  return (
    before.source.state === after.source.state &&
    before.target.state === after.target.state &&
    sameSet(before.source.hashes, after.source.hashes) &&
    sameSet(before.target.hashes, after.target.hashes)
  )
}

export async function promoteWorkspace(
  context: {
    readonly client: AtomicClient
    readonly store: WorkspaceStore
    readonly invalidate: (repository: string) => void
  },
  descriptor: AtomicWorkspaceDescriptor,
): Promise<AtomicPromotionResult> {
  const { client, store } = context
  const cwd = descriptor.repository_root
  const reviewCall = { cwd, view: descriptor.view, into: descriptor.target_view }
  const insertCall = { cwd, view: descriptor.view, target: descriptor.target_view }
  let current = await store.save({ ...descriptor, phase: "reviewing", operation_id: randomUUID() })
  let insertionStarted = false
  let approved: AtomicWorkspaceDescriptor
  try {
    const before = await promotionSnapshot(client, descriptor)
    const target = new Set(before.target.hashes)
    // The log is newest first. Insert dependencies before dependents without broadening the approved set.
    const candidates = before.source.hashes.filter((hash) => !target.has(hash)).reverse()
    const initialReview = await client.triageReview(reviewCall)
    await store.event(current, initialReview)
    if (verdict(initialReview, descriptor, before.source.state, candidates) === "blocked") {
      current = await store.save({ ...current, phase: "stopped", retained_reason: "review_blocked" })
      return { kind: "blocked", descriptor: current, review: initialReview }
    }
    const exact = await client[workspaceCommands].exactInsertSupported({ cwd })
    const paths = await reviewedPaths(client, cwd, candidates)
    const files = await fileProjection(descriptor.sandbox_dir, paths)
    const preview = await client[workspaceCommands].insertPreview(insertCall)
    await store.event(current, { exact, preview, before, candidates, files: [...files] })
    if (!unchanged(before, await promotionSnapshot(client, descriptor))) {
      throw workspaceError("promotion_conflict", "promotion", "A view changed during review. Start a new review.")
    }
    const finalReview = await client.triageReview(reviewCall)
    if (verdict(finalReview, descriptor, before.source.state, candidates) === "blocked") {
      current = await store.save({ ...current, phase: "stopped", retained_reason: "review_blocked" }, finalReview)
      return { kind: "blocked", descriptor: current, review: finalReview }
    }
    current = await store.save({ ...current, phase: "promoting" }, finalReview)
    if (candidates.length > 0) {
      insertionStarted = true
      await client[workspaceCommands].insertReviewed({ ...insertCall, exact, hashes: candidates })
    }
    const after = await promotionSnapshot(client, descriptor)
    const actual = await fileProjection(cwd, paths)
    if (
      !sameSet(after.target.hashes, [...before.target.hashes, ...candidates]) ||
      !sameSet(after.source.hashes, before.source.hashes) ||
      after.source.state !== before.source.state ||
      paths.some((path) => actual.get(path) !== files.get(path))
    ) {
      throw workspaceError(
        "operation_indeterminate",
        "promotion",
        "Inserted history or file content does not match the reviewed changes.",
        true,
      )
    }
    approved = await store.save({
      ...current,
      phase: "promoted",
      promoted_generation: after.source.state,
      retained_reason: undefined,
    })
  } catch (error) {
    const knownBeforeWrite = error instanceof AtomicError && !error.sideEffectsPossible
    const uncertain =
      (insertionStarted && !knownBeforeWrite) ||
      (error instanceof AtomicError && error.code === "operation_indeterminate")
    await store.save({
      ...current,
      phase: uncertain ? "indeterminate" : "stopped",
      retained_reason: error instanceof AtomicError ? error.code : "promotion_failed",
    })
    if (uncertain) {
      throw workspaceError(
        "operation_indeterminate",
        "promotion",
        "Insertion needs manual reconciliation; automatic retry is disabled.",
        true,
      )
    }
    throw error
  }
  context.invalidate(cwd)
  return { kind: "promoted", descriptor: approved }
}
