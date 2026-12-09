import * as z from "zod"

import { AtomicQueryDepthSchema, AtomicQueryPlanInputSchema, AtomicValidationProfileSchema } from "./contracts/query"
import { ATOMIC_INTENT_KINDS, ATOMIC_MEMORY_KINDS } from "./contracts/vault"
import { AtomicError } from "./errors"
import { AtomicEvidenceManifestSchema, AtomicEvidencePathSchema } from "./evidence"
import { atomicIntentAuthorInput, reviewTarget } from "./intent-author"
import { runViewId, workspaceId } from "./workspace-descriptor"

const text = z.string().refine((value) => value.trim() !== "" && !value.includes("\0"))
const listLimit = z.number().int().min(1).max(100).default(20)
const urn = z.string().regex(/^urn:[^\s,\0]+$/i)
const intentId = { intent_id: text }
const viewName = text.refine((value) => !value.startsWith("-"))
export const atomicRecordingKeyPattern = /^(opencode|pi|codex):[1-9]\d*$/
const reviewer = text.refine((value) => !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(value))

const atomicGitBridgeInput = z.discriminatedUnion("operation", [
  z.strictObject({ operation: z.literal("preview") }),
  z.strictObject({ operation: z.literal("import"), confirm: z.literal(true) }),
  z.strictObject({ operation: z.literal("verify") }),
  z.strictObject({
    operation: z.literal("publish"),
    view: z.union([workspaceId, runViewId]),
    branch: z
      .string()
      .regex(/^(?!-|HEAD$|refs\/)[^\s\0]+$/)
      .max(255),
  }),
])
const opId = z.string().regex(/^[A-Za-z2-7]{4,64}$/)

export const atomicOperationInputs = {
  atomic_workspace: z.strictObject({
    operation: z.literal("discard_recording"),
    recording_key: z
      .string()
      .regex(atomicRecordingKeyPattern)
      .refine((key) => Number.isSafeInteger(Number(key.slice(key.indexOf(":") + 1)))),
  }),
  atomic_vcs: z.discriminatedUnion("operation", [
    z.strictObject({ operation: z.literal("status") }),
    z.strictObject({ operation: z.literal("diff") }),
    z.strictObject({ operation: z.literal("log"), limit: listLimit }),
    z.strictObject({ operation: z.literal("change"), change_hash: text }),
    z.strictObject({ operation: z.literal("candidates"), view: viewName.optional(), into: viewName.optional() }),
    z.strictObject({ operation: z.literal("triage"), view: viewName.optional(), into: viewName.optional() }),
    z.strictObject({
      operation: z.literal("evidence_manifest"),
      evidence_dir: AtomicEvidencePathSchema,
      limit: listLimit,
    }),
    z.strictObject({
      operation: z.literal("evidence_verify"),
      evidence_dir: AtomicEvidencePathSchema,
      manifest: AtomicEvidenceManifestSchema,
    }),
    z.strictObject({ operation: z.literal("evidence_render"), manifest: AtomicEvidenceManifestSchema }),
    z.strictObject({
      operation: z.literal("view_split"),
      view: viewName.optional(),
      limit: z.number().int().min(1).max(20).default(10),
    }),
    z.strictObject({
      operation: z.literal("provenance"),
      change_hash: text,
      sign: z.boolean().optional(),
      identity: text.optional(),
    }),
    z
      .strictObject({
        operation: z.literal("review"),
        from: viewName.optional(),
        to: viewName.optional(),
        view: viewName.optional(),
        intent: text.optional(),
        change: text.optional(),
        turn: text.optional(),
        findings: text.optional(),
        risk_profile: text.optional(),
        details: z.boolean().optional(),
        html: z.boolean().optional(),
      })
      .refine((input) => (input.from === undefined) === (input.to === undefined)),
  ]),
  atomic_op: z.discriminatedUnion("operation", [
    z.strictObject({ operation: z.literal("log"), limit: listLimit }),
    z.strictObject({ operation: z.literal("show"), op_id: opId }),
    z.strictObject({ operation: z.literal("undo"), op_id: opId.optional() }),
    z.strictObject({ operation: z.literal("restore"), op_id: opId }),
  ]),
  atomic_query: z.discriminatedUnion("operation", [
    z.strictObject({ operation: z.literal("search"), query: text, limit: listLimit }),
    z.strictObject({
      operation: z.literal("code"),
      query: text,
      limit: listLimit,
      path_filter: text.optional(),
      file_type: z
        .string()
        .regex(/^\w[\w+-]{0,31}$/)
        .optional(),
      case_insensitive: z.boolean().optional(),
    }),
    z.strictObject({ operation: z.literal("entities"), file_path: text, limit: listLimit }),
    z.strictObject({
      operation: z.literal("neighbors"),
      node_id: text,
      limit: listLimit,
      depth: AtomicQueryDepthSchema.optional(),
      predicate: text.optional(),
    }),
    z.strictObject({ operation: z.literal("callers"), symbol: text, depth: z.literal(1).optional(), limit: listLimit }),
    z.strictObject({ operation: z.literal("plan"), plan: AtomicQueryPlanInputSchema }),
    z.strictObject({
      operation: z.literal("validate"),
      profile: AtomicValidationProfileSchema.optional(),
      shape: text.optional(),
      node: text.optional(),
    }),
    z.strictObject({
      operation: z.literal("ask"),
      question: text,
      max_turns: z.number().int().min(1).max(20).optional(),
    }),
  ]),
  atomic_session: z.discriminatedUnion("operation", [
    z.strictObject({ operation: z.literal("show"), session_id: text.optional() }),
    z.strictObject({ operation: z.literal("status") }),
    z.strictObject({ operation: z.literal("attest_summary"), view: viewName.optional(), pending: viewName.optional() }),
  ]),
  atomic_why: z.strictObject({
    path: text,
    line: z.number().int().positive().optional(),
    symbol: text.optional(),
    sign: z.boolean().optional(),
  }),
  atomic_context: z.union([
    z.strictObject({
      operation: z.literal("search").optional(),
      query: text.optional(),
      intent_id: text.optional(),
      files: z.array(text).optional(),
      limit: z.number().int().positive().optional(),
      budget_chars: z.number().int().positive().optional(),
    }),
    z.strictObject({ operation: z.literal("pull"), path: text, revision: text }),
    z.strictObject({ operation: z.literal("goal_summaries"), goal: text }),
  ]),
  atomic_sync: z.strictObject({}),
  atomic_intent: z.discriminatedUnion("operation", [
    atomicIntentAuthorInput,
    z
      .strictObject({
        operation: z.literal("new"),
        title: text,
        kind: z.enum(ATOMIC_INTENT_KINDS).optional(),
        review: reviewTarget.optional(),
      })
      .refine((input) => input.review === undefined || input.kind === undefined),
    z.strictObject({ operation: z.literal("done"), ...intentId, reviewer }),
    z.strictObject({
      operation: z.literal("review"),
      review: reviewTarget,
      reviewer,
      view: viewName.optional(),
      into: viewName.optional(),
    }),
    z.strictObject({ operation: z.literal("list") }),
    z.strictObject({
      operation: z.literal("graph"),
      ...intentId,
      max_nodes: z.number().int().min(1).max(5000).optional(),
    }),
    z.strictObject({ operation: z.literal("delete"), ...intentId }),
    z.strictObject({ operation: z.literal("link"), ...intentId, goal: text }),
    z.strictObject({
      operation: z.literal("publish_review"),
      ...intentId,
      change: text.optional(),
      findings: text.optional(),
      dry_run: z.boolean().optional(),
    }),
    z.strictObject({ operation: z.enum(["show", "validate", "attest", "start", "submit_review"]), ...intentId }),
  ]),
  atomic_memory: z.union([
    z.strictObject({
      operation: z.literal("new").optional(),
      kind: z.enum(ATOMIC_MEMORY_KINDS),
      text,
      derived_from: z.array(urn).optional(),
      about: z.array(urn).optional(),
    }),
    z.strictObject({ operation: z.literal("list"), limit: listLimit }),
    z.strictObject({ operation: z.literal("show"), memory_id: text }),
    z.strictObject({ operation: z.literal("verify"), memory_id: text }),
  ]),
} as const

const READ_OPERATIONS: Readonly<Record<string, readonly string[]>> = {
  atomic_context: ["search", "pull", "goal_summaries"],
  atomic_distill: ["plan"],
  atomic_git_bridge: ["preview", "verify"],
  atomic_op: ["log", "show"],
  atomic_query: ["search", "code", "entities", "neighbors", "callers", "plan", "validate", "ask"],
  atomic_session: ["show", "status", "attest_summary"],
  atomic_vcs: [
    "status",
    "diff",
    "log",
    "change",
    "candidates",
    "triage",
    "view_split",
    "provenance",
    "review",
    "evidence_manifest",
    "evidence_verify",
    "evidence_render",
  ],
  atomic_workspace: ["inspect"],
  atomic_intent: ["list", "show", "graph", "validate", "attest", "done"],
  atomic_memory: ["list", "show", "verify"],
}

/** Whether a semantic tool call can change the repository or vault. Unknown shapes count as mutations. */
export function atomicOperationMutates(tool: string, input: unknown): boolean {
  if (tool === "atomic_sync") return true
  if (tool === "atomic_why") return false
  const reads = READ_OPERATIONS[tool]
  if (reads === undefined) return true
  if (typeof input !== "object" || input === null || Array.isArray(input)) return true
  const operation = "operation" in input ? input.operation : undefined
  if (tool === "atomic_context" && operation === undefined) return false
  if (tool === "atomic_intent" && operation === "publish_review" && "dry_run" in input && input.dry_run === true) {
    return false
  }
  return typeof operation !== "string" || !reads.includes(operation)
}

export type AtomicGitBridgeInput = z.infer<typeof atomicGitBridgeInput>

export function parseAtomicGitBridgeInput(input: unknown): AtomicGitBridgeInput {
  return parseAtomicOperationInput("atomic_git_bridge", atomicGitBridgeInput, input)
}

export function parseAtomicOperationInput<T>(tool: string, schema: z.ZodType<T>, input: unknown): T {
  const parsed = schema.safeParse(input)
  if (!parsed.success) {
    throw new AtomicError("invalid_input", {
      operation: tool,
      sideEffectsPossible: false,
      diagnostic: parsed.error.issues.map(({ path, code }) => `${path.join(".") || "(input)"}: ${code}`).join("; "),
    })
  }
  return parsed.data
}
