import * as z from "zod"

const ATOMIC_REVIEW_SEVERITIES = ["critical", "high", "medium", "low", "info"] as const
export type AtomicReviewSeverity = (typeof ATOMIC_REVIEW_SEVERITIES)[number]

export type AtomicReviewBlockOn = "none" | "critical" | "high" | "medium"

const SEVERITY_RANK: Readonly<Record<AtomicReviewSeverity, number>> = {
  info: 0,
  low: 1,
  medium: 2,
  high: 3,
  critical: 4,
}

const BLOCK_THRESHOLD: Readonly<Record<Exclude<AtomicReviewBlockOn, "none">, number>> = {
  medium: SEVERITY_RANK.medium,
  high: SEVERITY_RANK.high,
  critical: SEVERITY_RANK.critical,
}

const AtomicReviewLocationSchema = z
  .object({
    path: z.string(),
    side: z.string().optional(),
    start_line: z.number().int().optional(),
    end_line: z.number().int().optional(),
  })
  .loose()

const AtomicReviewFindingSchema = z
  .object({
    analyzer: z.string().optional(),
    change: z.string().optional(),
    summary: z.string(),
    severity: z.string().optional(),
    confidence: z.string().optional(),
    locations: z.array(AtomicReviewLocationSchema).optional(),
    requirement_or_rule: z
      .object({
        id: z.string(),
        explanation: z.string().optional(),
      })
      .loose()
      .optional(),
    proposed_correction: z.string().optional(),
  })
  .loose()

export type AtomicReviewFinding = z.infer<typeof AtomicReviewFindingSchema>

const AtomicReviewAnalysisSchema = z
  .object({
    schema: z.string().optional(),
    analyzer: z.string().optional(),
    analyzer_version: z.string().optional(),
    findings: z.array(AtomicReviewFindingSchema).default([]),
  })
  .loose()

const AtomicReviewRiskAssessmentSchema = z
  .object({
    rating: z.string().default("unknown"),
    confidence: z.string().optional(),
    coverage: z.string().optional(),
    rationale: z.string().optional(),
  })
  .loose()

const AtomicReviewRiskSchema = z
  .object({
    assessment: AtomicReviewRiskAssessmentSchema.optional(),
    findings: z.array(AtomicReviewFindingSchema).optional(),
  })
  .loose()

const AtomicReviewComparisonFileSchema = z
  .object({
    path: z.string(),
    status: z.string().optional(),
    content_status: z.string().optional(),
    analysis: AtomicReviewAnalysisSchema.optional(),
    finding_states: z.record(z.string(), z.unknown()).optional(),
  })
  .loose()

export const AtomicReviewReportSchema = z
  .object({
    schema_version: z.number().int().positive(),
    purpose: z.string(),
    independent_approval: z.boolean().optional(),
    selection: z
      .object({
        kind: z.string(),
        value: z.string(),
        reason: z.string().optional(),
      })
      .loose()
      .optional(),
    source: z
      .object({
        view: z.string().optional(),
        parent_view: z.string().nullable().optional(),
        view_state: z.string().optional(),
      })
      .loose()
      .optional(),
    view_snapshot: z
      .object({
        view: z.string().optional(),
        state: z.string().optional(),
        paths: z.array(z.string()).optional(),
        analysis: AtomicReviewAnalysisSchema.optional(),
        risk: AtomicReviewRiskSchema.optional(),
      })
      .loose()
      .optional(),
    view_comparison: z
      .object({
        from: z.union([z.string(), z.object({ view: z.string(), state: z.string().optional() }).loose()]).optional(),
        to: z.union([z.string(), z.object({ view: z.string(), state: z.string().optional() }).loose()]).optional(),
        files: z.array(AtomicReviewComparisonFileSchema).optional(),
        diagnostics: z.array(z.string()).optional(),
      })
      .loose()
      .optional(),
    changes: z
      .array(
        z
          .object({
            hash: z.string().optional(),
            analysis: AtomicReviewAnalysisSchema.optional(),
            risk: AtomicReviewRiskSchema.optional(),
          })
          .loose(),
      )
      .optional(),
    warnings: z.array(z.unknown()).optional(),
    graph: z
      .object({
        diagnostics: z.array(z.string()).optional(),
        risk: AtomicReviewRiskSchema.optional(),
      })
      .loose()
      .optional(),
  })
  .loose()

export type AtomicReviewReport = z.infer<typeof AtomicReviewReportSchema>

export const AtomicReviewPublishResultSchema = z
  .object({
    review_id: z.string().optional(),
    source_intent: z.string().optional(),
    dry_run: z.boolean().optional(),
    status: z.string().optional(),
  })
  .loose()

export type AtomicReviewPublishResult = z.infer<typeof AtomicReviewPublishResultSchema>

export type AtomicAuditSummary = {
  readonly riskRating: string
  readonly totalFindings: number
  readonly counts: Readonly<Record<AtomicReviewSeverity, number>>
  readonly blocked: boolean
  readonly blockOn: AtomicReviewBlockOn
  readonly blockingFindings: readonly AtomicReviewFinding[]
}

function normalizeSeverity(raw: string | undefined): AtomicReviewSeverity {
  const lowered = raw?.trim().toLowerCase()
  if (lowered === "critical" || lowered === "high" || lowered === "medium" || lowered === "low" || lowered === "info") {
    return lowered
  }
  return "info"
}

export function collectAtomicReviewFindings(report: AtomicReviewReport): readonly AtomicReviewFinding[] {
  const findings: AtomicReviewFinding[] = []
  if (report.view_snapshot?.analysis?.findings !== undefined) {
    findings.push(...report.view_snapshot.analysis.findings)
  }
  if (report.view_snapshot?.risk?.findings !== undefined) {
    findings.push(...report.view_snapshot.risk.findings)
  }
  for (const file of report.view_comparison?.files ?? []) {
    if (file.analysis?.findings !== undefined) findings.push(...file.analysis.findings)
  }
  for (const change of report.changes ?? []) {
    if (change.analysis?.findings !== undefined) findings.push(...change.analysis.findings)
    if (change.risk?.findings !== undefined) findings.push(...change.risk.findings)
  }
  if (report.graph?.risk?.findings !== undefined) {
    findings.push(...report.graph.risk.findings)
  }
  return findings
}

export function summarizeAtomicReviewReport(
  report: AtomicReviewReport,
  blockOn: AtomicReviewBlockOn = "critical",
): AtomicAuditSummary {
  const findings = collectAtomicReviewFindings(report)
  const counts: Record<AtomicReviewSeverity, number> = {
    critical: 0,
    high: 0,
    medium: 0,
    low: 0,
    info: 0,
  }
  const blockingFindings: AtomicReviewFinding[] = []
  const threshold = blockOn === "none" ? Number.POSITIVE_INFINITY : BLOCK_THRESHOLD[blockOn]

  for (const finding of findings) {
    const severity = normalizeSeverity(finding.severity)
    counts[severity] += 1
    if (SEVERITY_RANK[severity] >= threshold) {
      blockingFindings.push(finding)
    }
  }

  const riskRating =
    report.graph?.risk?.assessment?.rating ??
    report.view_snapshot?.risk?.assessment?.rating ??
    report.changes?.find((change) => change.risk?.assessment?.rating !== undefined)?.risk?.assessment?.rating ??
    "unknown"

  return {
    riskRating,
    totalFindings: findings.length,
    counts,
    blocked: blockingFindings.length > 0,
    blockOn,
    blockingFindings,
  }
}
