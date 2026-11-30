import * as z from "zod"

const GraphNodeSchema = z.object({
  id: z.string(),
  types: z.array(z.string()),
  label: z.string(),
  summary: z.string().optional(),
  source: z.string(),
  metadata: z.record(z.string(), z.unknown()).optional(),
})

export const AtomicQuerySearchSchema = z.array(GraphNodeSchema)

export const AtomicQueryCodeSchema = z.object({
  matches: z.array(
    z.object({
      path: z.string(),
      line_number: z.number(),
      line_content: z.string(),
      byte_offset: z.number(),
      submatch_start: z.number(),
      submatch_end: z.number(),
    }),
  ),
  total_matches: z.number(),
  dir_facets: z.array(z.tuple([z.string(), z.number()])),
})

export const AtomicQueryEntitiesSchema = z.array(
  z.object({
    name: z.string(),
    kind: z.string(),
    file: z.string(),
    line: z.number(),
    end_line: z.number(),
    column: z.number(),
    signature: z.string(),
    exported: z.boolean(),
  }),
)

export const AtomicQueryNeighborsSchema = z.object({
  nodes: z.array(GraphNodeSchema),
  edges: z.array(z.object({ from_id: z.string(), to_id: z.string(), kind: z.string() })),
})

export const AtomicQueryCallersSchema = z.array(
  z.object({
    path: z.string(),
    name: z.string(),
    line: z.number().int().positive(),
    summary: z.string(),
  }),
)

const operationsSlice = z.object({
  operations: z.array(z.record(z.string(), z.unknown())),
  total: z.number().int().nonnegative(),
  truncated: z.boolean(),
})

export const AtomicQueryPlanResultSchema = AtomicQueryNeighborsSchema.extend({
  step_stats: z.array(
    z.object({
      step_type: z.string(),
      result_count: z.number().int().nonnegative(),
      elapsed_ms: z.number().nonnegative(),
    }),
  ),
  elapsed_ms: z.number().nonnegative(),
  patch_evidence: z
    .array(
      z.object({
        change_iri: z.string(),
        status: z.string(),
        graph_ops: operationsSlice.optional(),
        file_ops: operationsSlice.optional(),
        content_blob: z
          .object({
            hash: z.string(),
            bytes: z.array(z.number().int().min(0).max(255)),
            total_bytes: z.number().int().nonnegative(),
            truncated: z.boolean(),
          })
          .optional(),
        removed_preimage: z.literal("unsupported").optional(),
      }),
    )
    .optional(),
})

export const AtomicQueryDepthSchema = z.union([z.literal(1), z.literal(2)])
const selector = z.string().min(1).max(4096)
const bind = z
  .string()
  .regex(/^[a-zA-Z_]\w*$/)
  .max(128)
  .optional()
const planLimit = z.number().int().min(1).max(100)

export const AtomicQueryPlanInputSchema = z.strictObject({
  schema_version: z.literal(1),
  steps: z
    .array(
      z.discriminatedUnion("type", [
        z.strictObject({ type: z.literal("kg_search"), query: selector, limit: planLimit.optional(), bind }),
        z.strictObject({
          type: z.literal("kg_neighbors"),
          node_id: selector,
          depth: AtomicQueryDepthSchema.optional(),
          bind,
        }),
        z.strictObject({
          type: z.literal("patch_evidence"),
          change_iri: selector,
          limits: z.strictObject({ max_operations: planLimit }),
        }),
      ]),
    )
    .min(1)
    .max(20),
})

export type AtomicQueryPlan = z.infer<typeof AtomicQueryPlanInputSchema>
export type AtomicQueryPlanResult = z.infer<typeof AtomicQueryPlanResultSchema>
export type AtomicQueryCaller = z.infer<typeof AtomicQueryCallersSchema>[number]

export const AtomicValidationProfileSchema = z.enum(["projection", "publication"])
export type AtomicValidationProfile = z.infer<typeof AtomicValidationProfileSchema>

export const AtomicQueryAskResultSchema = z.looseObject({
  answer: z.string(),
  query: z.string(),
  model: z.string().optional(),
  input_tokens: z.number().int().nonnegative().optional(),
  output_tokens: z.number().int().nonnegative().optional(),
  tool_trace: z
    .array(
      z.looseObject({
        arguments: z.record(z.string(), z.unknown()).optional(),
        is_error: z.boolean().optional(),
        result_preview: z.string().optional(),
      }),
    )
    .optional(),
})
export type AtomicQueryAskResult = z.infer<typeof AtomicQueryAskResultSchema>

const ValidationResultSchema = z.looseObject({
  details: z.array(z.looseObject({})),
  focus_node: z.string(),
  result_messages: z.array(z.looseObject({ rdf_literal: z.string(), value: z.string() })),
  result_path: z.string().nullable(),
  result_severity: z.string(),
  source_constraint_component: z.string(),
  source_shape: z.string(),
  value: z.string().nullable(),
})

export const AtomicValidationReportSchema = z.object({
  engine: z.string(),
  engine_version: z.string(),
  profile: AtomicValidationProfileSchema,
  profile_identity: z.string(),
  snapshot_identity: z.string(),
  conforms: z.boolean(),
  scope: z.string(),
  target_coverage: z.array(z.object({ shape: z.string(), applicable: z.int(), evaluated: z.int() })),
  diagnostics: z.array(z.string()),
  results: z.array(ValidationResultSchema),
  report_ntriples: z.string(),
})

export const AtomicPublicationReportSchema = AtomicValidationReportSchema.extend({
  profile: z.literal("publication"),
  scope: z.literal("snapshot"),
})

export type AtomicValidationReport = z.infer<typeof AtomicValidationReportSchema>
export type AtomicPublicationReport = z.infer<typeof AtomicPublicationReportSchema>
export type AtomicGraphNode = z.infer<typeof GraphNodeSchema>
export type AtomicCodeMatches = z.infer<typeof AtomicQueryCodeSchema>
export type AtomicCodeEntity = z.infer<typeof AtomicQueryEntitiesSchema>[number]
export type AtomicNeighbors = z.infer<typeof AtomicQueryNeighborsSchema>
