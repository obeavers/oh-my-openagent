import { randomUUID } from "node:crypto"
import type { AtomicClient } from "./client"
import { workspaceCommands } from "./client-workspace"
import {
  type AtomicAuditSummary,
  type AtomicPublicationReport,
  type AtomicReviewBlockOn,
  type AtomicReviewReport,
  type AtomicTriageReview,
  summarizeAtomicReviewReport,
} from "./contracts"
import { AtomicError } from "./errors"
import type { AtomicWorkspaceDescriptor } from "./workspace-descriptor"
import { workspaceError } from "./workspace-paths"
import { fileProjection, promotionSnapshot, reviewedPaths, sameSet, sourceFilesVerified } from "./workspace-snapshot"
import type { WorkspaceStore } from "./workspace-store"

export type AtomicPromotionAuditOptions = {
  readonly enabled?: boolean
  readonly block_on?: AtomicReviewBlockOn
  readonly risk_profile?: string
}

export type AtomicPromotionResult =
  | {
      readonly kind: "promoted"
      readonly descriptor: AtomicWorkspaceDescriptor
      readonly auditSummary?: AtomicAuditSummary
    }
  | { readonly kind: "blocked"; readonly descriptor: AtomicWorkspaceDescriptor; readonly review: AtomicTriageReview }
  | {
      readonly kind: "publication_blocked"
      readonly descriptor: AtomicWorkspaceDescriptor
      readonly violations: AtomicPublicationReport["results"]
      readonly report: AtomicPublicationReport
    }
  | {
      readonly kind: "audit_blocked"
      readonly descriptor: AtomicWorkspaceDescriptor
      readonly reviewReport: AtomicReviewReport
      readonly auditSummary: AtomicAuditSummary
    }

export async function runPromotionAudit(
  client: AtomicClient,
  input: {
    readonly cwd: string
    readonly from: string
    readonly to: string
    readonly audit?: AtomicPromotionAuditOptions
  },
): Promise<{ readonly report: AtomicReviewReport; readonly summary: AtomicAuditSummary } | undefined> {
  if (input.audit?.enabled === false) return undefined
  if (client.version.major === 0 && client.version.minor < 23) return undefined
  try {
    const report = await client.review({
      cwd: input.cwd,
      from: input.from,
      to: input.to,
      riskProfile: input.audit?.risk_profile,
    })
    const summary = summarizeAtomicReviewReport(report, input.audit?.block_on ?? "critical")
    return { report, summary }
  } catch (error) {
    if (error instanceof AtomicError && error.code === "version_unsupported") return undefined
    throw error
  }
}

export type AtomicTriageSummary = {
  readonly verdict: string
  readonly feature: string
  readonly target: string
  readonly changes: number
  readonly files: number
  readonly criteria_met: number
  readonly criteria_unmet: number
  readonly findings_block: number
  readonly findings_warn: number
  readonly findings_info: number
  readonly triage_code?: string
  readonly triage_review_target?: string
  readonly findings: readonly {
    readonly code: string
    readonly severity: "block" | "warn" | "info"
    readonly focus: string
    readonly message: string
    readonly remedy: string
    readonly suggested_query?: string
  }[]
}

export function triageBlocker(review: AtomicTriageReview) {
  const finding = review.findings.find((item) => item.code === "ORPHAN_CHANGE" || item.severity === "block")
  const triageCode = finding && /^[A-Z][A-Z0-9_]{0,79}$/.test(finding.code) ? finding.code : "REVIEW_BLOCKED"
  const target =
    finding?.code === "UNREVIEWED_CHANGE" ? /:intent:([0-9A-HJKMNP-TV-Z]{26})$/.exec(finding.focus)?.[1] : undefined
  return { triage_code: triageCode, ...(target ? { triage_review_target: target } : {}) }
}

export function summarizeTriageReview(review: AtomicTriageReview): AtomicTriageSummary {
  const blocked =
    review.verdict !== "ready" ||
    review.summary.findings_block > 0 ||
    review.findings.some((finding) => finding.code === "ORPHAN_CHANGE" || finding.severity === "block")
  return {
    verdict: review.verdict,
    feature: review.inputs.feature,
    target: review.inputs.target,
    changes: review.summary.changes,
    files: review.summary.files,
    criteria_met: review.summary.criteria_met,
    criteria_unmet: review.summary.criteria_unmet,
    findings_block: review.summary.findings_block,
    findings_warn: review.summary.findings_warn,
    findings_info: review.summary.findings_info,
    ...(blocked ? triageBlocker(review) : {}),
    findings: review.findings.map(({ code, severity, focus, message, remedy, suggested_query }) => ({
      code,
      severity,
      focus,
      message,
      remedy,
      ...(suggested_query !== undefined ? { suggested_query } : {}),
    })),
  }
}

export function promotionVerdict(
  review: AtomicTriageReview,
  descriptor: Pick<AtomicWorkspaceDescriptor, "view" | "target_view">,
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
    review.inputs.closure_additions.every((hash) => candidates.includes(hash))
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
    readonly audit?: AtomicPromotionAuditOptions
  },
  descriptor: AtomicWorkspaceDescriptor,
): Promise<AtomicPromotionResult> {
  const { client, store } = context
  const commands = client[workspaceCommands]
  const cwd = descriptor.repository_root
  const reviewCall = { cwd, view: descriptor.view, into: descriptor.target_view }
  const insertCall = { cwd, view: descriptor.view, target: descriptor.target_view }
  let current = await store.save({
    ...descriptor,
    phase: "reviewing",
    operation_id: randomUUID(),
    triage_code: undefined,
    triage_review_target: undefined,
  })
  let insertionStarted = false
  let insertionCompleted = false
  let approved: AtomicWorkspaceDescriptor
  let auditSummary: AtomicAuditSummary | undefined
  try {
    const before = await promotionSnapshot(client, descriptor)
    if ((await commands.conflicts({ cwd })).length !== 0) {
      throw workspaceError("promotion_conflict", "promotion", "The target already has conflicts.")
    }
    const target = new Set(before.target.hashes)
    // The log is newest first. Insert dependencies before dependents without broadening the approved set.
    const candidates = before.source.hashes.filter((hash) => !target.has(hash)).reverse()
    const review = await client.triageReview(reviewCall)
    await store.event(current, review)
    if (promotionVerdict(review, descriptor, before.source.state, candidates) === "blocked") {
      current = await store.save({
        ...current,
        phase: "stopped",
        retained_reason: "review_blocked",
        ...triageBlocker(review),
      })
      return { kind: "blocked", descriptor: current, review }
    }
    const exact = await commands.exactInsertSupported({ cwd })
    const paths = await reviewedPaths(client, cwd, candidates)
    const source = new Set(before.source.hashes)
    // A previous promotion can have changed the target since this sandbox diverged.
    const targetOnly = before.target.hashes.filter((hash) => !source.has(hash))
    const targetPaths = new Set(await reviewedPaths(client, cwd, paths.length === 0 ? [] : targetOnly))
    const comparablePaths = paths.filter((path) => !targetPaths.has(path))
    const files = await fileProjection(descriptor.sandbox_dir, paths)
    const targetBeforeFiles = await fileProjection(cwd, paths)
    const receipt = descriptor.stopped_source
    // Atomic can report a sibling edit as source dirt without changing its view or bytes.
    if (!sourceFilesVerified({ status: before.sourceStatus, receipt, files, targetPaths })) {
      throw workspaceError("invalid_input", "promotion", "The source working copy has unrecorded changes.")
    }
    const preview = await commands.insertPreview(insertCall)
    await store.event(current, {
      exact,
      preview,
      before,
      candidates,
      files: [...files],
      targetBeforeFiles: [...targetBeforeFiles],
      targetOnly,
    })
    const publication = await client.queryValidatePublication({ cwd: descriptor.sandbox_dir })
    if (!publication.conforms) {
      current = await store.save({ ...current, phase: "stopped", retained_reason: "publication_blocked" }, publication)
      return {
        kind: "publication_blocked",
        descriptor: current,
        violations: publication.results,
        report: publication,
      }
    }
    if (candidates.length > 0) {
      const audit = await runPromotionAudit(client, {
        cwd,
        from: descriptor.view,
        to: descriptor.target_view,
        audit: context.audit,
      })
      if (audit !== undefined) {
        auditSummary = audit.summary
        await store.event(current, { audit: audit.summary })
        if (audit.summary.blocked) {
          current = await store.save(
            {
              ...current,
              phase: "stopped",
              retained_reason: "review_blocked",
              triage_code: "AUDIT_BLOCKED",
            },
            audit.report,
          )
          return {
            kind: "audit_blocked",
            descriptor: current,
            reviewReport: audit.report,
            auditSummary: audit.summary,
          }
        }
      }
    }
    const preInsert = await promotionSnapshot(client, descriptor)
    const preInsertFiles = await fileProjection(descriptor.sandbox_dir, paths)
    const preInsertTargetFiles = await fileProjection(cwd, paths)
    if (
      !unchanged(before, preInsert) ||
      !sourceFilesVerified({ status: preInsert.sourceStatus, receipt, files: preInsertFiles, targetPaths }) ||
      paths.some(
        (path) =>
          files.get(path) !== preInsertFiles.get(path) ||
          targetBeforeFiles.get(path) !== preInsertTargetFiles.get(path),
      ) ||
      (await commands.conflicts({ cwd })).length !== 0
    ) {
      throw workspaceError(
        "promotion_conflict",
        "promotion",
        "The target or source changed before insertion. Start a new review.",
      )
    }
    current = await store.save({ ...current, phase: "promoting" }, review)
    if (candidates.length > 0) {
      insertionStarted = true
      await commands.insertReviewed({ ...insertCall, exact, hashes: candidates })
      insertionCompleted = true
    }
    const after = await promotionSnapshot(client, descriptor)
    const conflicts = await commands.conflicts({ cwd })
    const actual = await fileProjection(cwd, paths)
    const afterSourceFiles = await fileProjection(descriptor.sandbox_dir, paths)
    if (
      !sameSet(after.target.hashes, [...before.target.hashes, ...candidates]) ||
      !sameSet(after.source.hashes, before.source.hashes) ||
      after.source.state !== before.source.state ||
      conflicts.length !== 0 ||
      !sourceFilesVerified({ status: after.sourceStatus, receipt, files: afterSourceFiles, targetPaths }) ||
      paths.some((path) => afterSourceFiles.get(path) !== files.get(path)) ||
      comparablePaths.some((path) => actual.get(path) !== files.get(path))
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
      insertionCompleted ||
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
  return auditSummary === undefined
    ? { kind: "promoted", descriptor: approved }
    : { kind: "promoted", descriptor: approved, auditSummary }
}
