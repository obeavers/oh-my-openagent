import * as z from "zod"

export const AtomicVaultCandidatesSchema = z.object({
  candidate_authority: z.literal("untrusted_historical_data"),
  mode: z.literal("candidates"),
  schema_version: z.literal(1),
  candidates: z.array(
    z.object({
      kind: z.string(),
      memory_id: z.string(),
      kg_node_id: z.string().optional(),
      path: z.string(),
      revision_hash: z.string(),
      score: z.number(),
    }),
  ),
})

export const AtomicVaultEntrySchema = z.object({
  schema_version: z.literal(1),
  mode: z.literal("vault_entry_body"),
  path: z.string(),
  revision_hash: z.string(),
  content_authority: z.string(),
  content: z.string(),
})

export const AtomicGoalSummariesSchema = z.record(z.string(), z.unknown())

export type AtomicVaultCandidate = z.infer<typeof AtomicVaultCandidatesSchema>["candidates"][number]
export type AtomicVaultEntry = z.infer<typeof AtomicVaultEntrySchema>

export const ATOMIC_INTENT_KINDS = ["feature", "review", "bug", "chore", "remediation"] as const
const ATOMIC_INTENT_STATUSES = ["backlog", "planned", "in_progress", "needs-review", "done", "icebox"] as const
export const ATOMIC_MEMORY_KINDS = ["decision", "lesson", "constraint", "preference", "context"] as const

export type AtomicIntentKind = (typeof ATOMIC_INTENT_KINDS)[number]
export type AtomicIntentStatus = (typeof ATOMIC_INTENT_STATUSES)[number]
export type AtomicMemoryKind = (typeof ATOMIC_MEMORY_KINDS)[number]

export const AtomicVaultContextSchema = z.object({
  context_markdown: z.string(),
  memories: z.array(
    z.object({
      body: z.string().optional(),
      content_hash: z.string(),
      introduced_by: z.number().optional(),
      kg_node_id: z.string().optional(),
      kind: z.string(),
      memory_id: z.string(),
      name: z.string(),
      path: z.string(),
      preview: z.string(),
      recorded: z.boolean(),
      revision_hash: z.string(),
      score: z.number(),
      status: z.string(),
      truncated: z.boolean(),
      updated_at: z.string(),
      why_matched: z.string(),
    }),
  ),
  retrieval: z.object({
    budget_chars: z.number(),
    files: z.array(z.string()),
    intent: z.string().nullable(),
    limit: z.number(),
    query: z.array(z.string()),
    ranker_version: z.string(),
  }),
  schema_version: z.literal(1),
})

export const AtomicIntentListSchema = z.array(
  z.object({
    attested: z.string(),
    id: z.string(),
    kind: z.string(),
    status: z.string(),
    title: z.string(),
    verifies: z.string(),
  }),
)

export const AtomicIntentDocumentSchema = z.looseObject({
  "@id": z.string(),
  "@type": z.literal("Intent"),
  status: z.string(),
  title: z.string().optional(),
  why: z.string().optional(),
  revision_hash: z.string().optional(),
  kind: z.string().optional(),
  attributedTo: z.string().optional(),
  motivatedBy: z.string().optional(),
  dependsOn: z.array(z.looseObject({ edge: z.string(), to: z.string() })).optional(),
  hasAcceptanceCriterion: z.array(z.looseObject({ text: z.string(), acStatus: z.string() })).optional(),
  hasTask: z.array(z.looseObject({ text: z.string(), taskStatus: z.string() })).optional(),
})

export const AtomicMemoryCreatedSchema = z.object({ file: z.string(), id: z.string(), kind: z.string() })

export const AtomicMemoryListSchema = z.array(
  z.object({
    about: z.number(),
    attested: z.string(),
    id: z.string(),
    kind: z.string(),
    status: z.string(),
    verifies: z.string(),
  }),
)

export const AtomicMemoryDocumentSchema = z.looseObject({
  "@id": z.string(),
  "@type": z.literal("Memory"),
  memoryKind: z.string(),
  status: z.string(),
  text: z.string(),
})

export const AtomicIntentGraphSchema = z.looseObject({
  schema_version: z.literal(1),
  root: z.string(),
  snapshot_identity: z.string().optional(),
  generation: z.number().int().nonnegative().optional(),
  ontology_version: z.string().optional(),
  scope: z.string().optional(),
  nodes: z.array(
    z.looseObject({
      id: z.string(),
      types: z.array(z.string()),
      label: z.string(),
      summary: z.string().optional(),
      source: z.string().optional(),
      metadata: z
        .looseObject({
          turn_number: z.number().int().nonnegative().optional(),
          created_at: z.string().optional(),
        })
        .optional(),
    }),
  ),
  edges: z.array(z.looseObject({ from_id: z.string(), to_id: z.string(), kind: z.string() })),
})

export const AtomicConformanceResultSchema = z.looseObject({
  message: z.string(),
  focus_node: z.string().optional(),
  result_path: z.string().nullable().optional(),
  source_shape: z.string().optional(),
  result_severity: z.string().optional(),
})

export const AtomicEvidenceContextSchema = z.looseObject({
  intent_id: z.string(),
  intent_source_hash: z.string(),
  intent_substance_hash: z.string(),
  view_chain: z.array(
    z.looseObject({
      merkle: z.string(),
      name: z.string(),
      scope: z.string(),
    }),
  ),
})

export const AtomicConformanceJsonSchema = z.looseObject({
  conforms: z.boolean(),
  evidence_context: AtomicEvidenceContextSchema.optional(),
  results: z.array(AtomicConformanceResultSchema).default([]),
})

export type AtomicVaultContext = z.infer<typeof AtomicVaultContextSchema>
export type AtomicIntentSummary = z.infer<typeof AtomicIntentListSchema>[number]
export type AtomicIntentDocument = z.infer<typeof AtomicIntentDocumentSchema>
export type AtomicIntentGraph = z.infer<typeof AtomicIntentGraphSchema>
export type AtomicMemoryCreated = z.infer<typeof AtomicMemoryCreatedSchema>
export type AtomicMemorySummary = z.infer<typeof AtomicMemoryListSchema>[number]
export type AtomicMemoryDocument = z.infer<typeof AtomicMemoryDocumentSchema>
export type AtomicMemoryVerification = { readonly id: string; readonly author: string }
export type AtomicConformanceResult = z.infer<typeof AtomicConformanceResultSchema>
export type AtomicEvidenceContext = z.infer<typeof AtomicEvidenceContextSchema>

export type AtomicConformance = {
  readonly conforms: boolean
  readonly violations: readonly string[]
  readonly results?: readonly AtomicConformanceResult[]
  readonly evidence_context?: AtomicEvidenceContext
}

const CREATED_INTENT = /^Created intent: (\S+)$/m
const VERIFIED_MEMORY = /^Verified memory: (\S+)\n[ \t]+author: (\S+)$/m
const CONFORMS_LINE = /^conforms: (yes|no)(?: \((\d+) violation\(s\)\))?$/m
const VIOLATION_LINE = /^[ \t]+\u2717 (.+)$/gm

export function parseCreatedIntentId(stdout: string): string | undefined {
  return CREATED_INTENT.exec(stdout)?.[1]
}

/** `memory verify` prints this only for a valid signature; any other outcome exits non-zero. */
export function parseMemoryVerification(stdout: string): AtomicMemoryVerification | undefined {
  const match = VERIFIED_MEMORY.exec(stdout)
  return match === null ? undefined : { id: match[1] ?? "", author: match[2] ?? "" }
}

/** Parses structured `--json` conformance output first, falling back to plain-text `conforms:` output. */
export function parseConformance(stdout: string): AtomicConformance | undefined {
  if (stdout.trimStart().startsWith("{")) {
    try {
      const parsed = AtomicConformanceJsonSchema.safeParse(JSON.parse(stdout))
      if (parsed.success) {
        const { conforms, results, evidence_context } = parsed.data
        return {
          conforms,
          violations: results.map((item) => item.message),
          results,
          ...(evidence_context === undefined ? {} : { evidence_context }),
        }
      }
    } catch {
      // Fall through to text parser if stdout is not valid JSON.
    }
  }
  const report = CONFORMS_LINE.exec(stdout)
  if (report === null) return undefined
  const [, verdict, count] = report
  const violations = [...stdout.matchAll(VIOLATION_LINE)].map((match) => match[1] ?? "")
  if (count !== undefined && violations.length !== Number(count)) return undefined
  return { conforms: verdict === "yes", violations }
}
