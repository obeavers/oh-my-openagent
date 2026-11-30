import * as z from "zod"

export const AtomicTriageReviewSchema = z.object({
  reference: z.string(),
  verdict: z.string(),
  inputs: z.object({
    feature: z.string(),
    target: z.string(),
    view_merkle: z.string(),
    candidate_changes: z.array(z.string()),
    closure_additions: z.array(z.string()),
    intent_substance_hashes: z.record(z.string(), z.unknown()),
  }),
  summary: z.object({
    changes: z.number(),
    files: z.number(),
    criteria_met: z.number(),
    criteria_unmet: z.number(),
    findings_block: z.number(),
    findings_warn: z.number(),
    findings_info: z.number(),
  }),
  intents: z.array(z.record(z.string(), z.unknown())),
  changes: z.array(z.looseObject({ id: z.string(), message: z.string() })),
  findings: z.array(
    z.object({
      code: z.string(),
      severity: z.enum(["block", "warn", "info"]),
      focus: z.string(),
      message: z.string(),
      suggested_query: z.string().optional(),
      remedy: z.string(),
    }),
  ),
  // Atomic 0.22.1 omits the walkthrough when the reviewed view has no candidate changes.
  walkthrough: z.array(z.record(z.string(), z.unknown())).optional(),
})

export const AtomicAttestedTriageReviewSchema = AtomicTriageReviewSchema.extend({
  attributedTo: z.string(),
  contentHash: z.string(),
  proof: z.looseObject({
    "@type": z.string(),
    cryptosuite: z.string(),
    proofPurpose: z.string(),
    proofValue: z.string(),
    verificationMethod: z.string(),
  }),
})

export const AtomicTriageCandidatesSchema = z.object({
  feature: z.string(),
  target: z.string(),
  only_in_feature: z.array(z.string()),
  closure_additions: z.array(z.string()),
  baggage: z.array(z.string()),
})

export type AtomicTriageReview = z.infer<typeof AtomicTriageReviewSchema>
export type AtomicAttestedTriageReview = z.infer<typeof AtomicAttestedTriageReviewSchema>
export type AtomicTriageCandidates = z.infer<typeof AtomicTriageCandidatesSchema>
