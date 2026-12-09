import { Type, type TProperties } from "@sinclair/typebox"
import {
  ATOMIC_INTENT_REF_EDGES,
  AtomicError,
  atomicOperationMutates,
  atomicRecordingKeyPattern,
  type AtomicContextScope,
  type createAtomicOperations,
} from "@oh-my-opencode/atomic-core"
import type { SenpiExtensionAPI } from "../../extension/types"
import { atomicWorkspaceParameters, type registerAtomicWorkspaces } from "./workspaces"

const text = Type.String({ minLength: 1 })
const operation = (...names: readonly string[]) => Type.Union(names.map((name) => Type.Literal(name)))
const limit = Type.Optional(Type.Integer({ minimum: 1, maximum: 100 }))
const shape = <T extends TProperties>(value: T) => Type.Object(value, { additionalProperties: false })
const recovery = shape({
  operation: Type.Literal("discard_recording"),
  recording_key: Type.String({ pattern: atomicRecordingKeyPattern.source }),
})

const tools = {
  atomic_vcs: {
    description:
      "Inspect Atomic status, diff, log, a recorded change with its provenance, signed change provenance (provenance), a view's review candidates, a triage review summary (triage), an Atomic 0.23+ review audit report or HTML (review), or a proposed pull request stack for a view (view_split, a dry run that creates nothing); or capture, verify or render Merkle-pinned QA evidence.",
    parameters: shape({
      operation: operation(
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
      ),
      limit,
      change_hash: Type.Optional(text),
      sign: Type.Optional(Type.Boolean()),
      identity: Type.Optional(text),
      view: Type.Optional(text),
      into: Type.Optional(text),
      from: Type.Optional(text),
      to: Type.Optional(text),
      intent: Type.Optional(text),
      change: Type.Optional(text),
      turn: Type.Optional(text),
      findings: Type.Optional(text),
      risk_profile: Type.Optional(text),
      details: Type.Optional(Type.Boolean()),
      html: Type.Optional(Type.Boolean()),
      evidence_dir: Type.Optional(
        Type.String({ description: "Repository-relative subdirectory under .omo/evidence/." }),
      ),
      manifest: Type.Optional(
        shape({
          view: text,
          view_state: text,
          change_hashes: Type.Array(text),
          files: Type.Array(shape({ path: text, sha256: text })),
        }),
      ),
    }),
  },
  atomic_op: {
    description:
      "Read the Atomic operation journal (log, show), undo this session's last operation, or restore the state after one of this session's operations. Undo and restore refuse when another actor's operation sits above the target.",
    parameters: shape({
      operation: operation("log", "show", "undo", "restore"),
      op_id: Type.Optional(text),
      limit,
    }),
    sequential: true,
  },
  atomic_query: {
    description:
      "Search the Atomic graph, find code, inspect file entities, follow a node's neighbors, run SHACL validation (validate), or ask a grounded question (ask).",
    parameters: shape({
      operation: operation("search", "code", "entities", "neighbors", "callers", "plan", "validate", "ask"),
      query: Type.Optional(text),
      file_path: Type.Optional(text),
      node_id: Type.Optional(text),
      limit,
      path_filter: Type.Optional(text),
      file_type: Type.Optional(text),
      case_insensitive: Type.Optional(Type.Boolean()),
      symbol: Type.Optional(text),
      depth: Type.Optional(Type.Union([Type.Literal(1), Type.Literal(2)])),
      predicate: Type.Optional(text),
      profile: Type.Optional(operation("projection", "publication")),
      shape: Type.Optional(text),
      node: Type.Optional(text),
      question: Type.Optional(text),
      max_turns: Type.Optional(Type.Integer({ minimum: 1, maximum: 20 })),
      plan: Type.Optional(
        shape({
          schema_version: Type.Literal(1),
          steps: Type.Array(Type.Object({ type: operation("kg_search", "kg_neighbors", "patch_evidence") })),
        }),
      ),
    }),
  },
  atomic_why: {
    description: "Read recorded blame, change rationale and linked intents for a repository-relative path.",
    parameters: shape({
      path: text,
      line: Type.Optional(Type.Integer({ minimum: 1 })),
      symbol: Type.Optional(text),
      sign: Type.Optional(Type.Boolean()),
    }),
  },
  atomic_session: {
    description: "Read a session ledger, recorder status, or pending attestation summary.",
    parameters: shape({
      operation: operation("show", "status", "attest_summary"),
      session_id: Type.Optional(text),
      view: Type.Optional(text),
      pending: Type.Optional(text),
    }),
  },
  atomic_context: {
    description: "Search vault candidates, pull a trusted revision, or read goal summaries.",
    parameters: shape({
      operation: Type.Optional(operation("search", "pull", "goal_summaries")),
      path: Type.Optional(text),
      revision: Type.Optional(text),
      goal: Type.Optional(text),
      query: Type.Optional(text),
      intent_id: Type.Optional(text),
      files: Type.Optional(Type.Array(text)),
      limit: Type.Optional(Type.Integer({ minimum: 1 })),
      budget_chars: Type.Optional(Type.Integer({ minimum: 1 })),
    }),
  },
  atomic_sync: {
    description: "Synchronize Atomic vault files and the vault database.",
    parameters: shape({}),
    sequential: true,
  },
  atomic_intent: {
    description:
      "Author or inspect Atomic intents, read intent dependency graphs, publish an Atomic 0.23+ review (publish_review), or prepare an independent human review. Never signs.",
    parameters: shape({
      operation: operation(
        "new",
        "author",
        "list",
        "show",
        "graph",
        "validate",
        "attest",
        "start",
        "submit_review",
        "review",
        "done",
        "delete",
        "link",
        "publish_review",
      ),
      intent_id: Type.Optional(text),
      max_nodes: Type.Optional(Type.Integer({ minimum: 1, maximum: 5000 })),
      title: Type.Optional(text),
      kind: Type.Optional(operation("feature", "review", "bug", "chore", "remediation")),
      why: Type.Optional(text),
      goal: Type.Optional(text),
      criteria: Type.Optional(Type.Array(text)),
      tasks: Type.Optional(
        Type.Array(
          shape({
            text,
            criteria: Type.Array(Type.Integer({ minimum: 1 }), { description: "One-based criterion indices" }),
            files: Type.Array(text),
          }),
        ),
      ),
      refs: Type.Optional(Type.Array(shape({ to: text, edge: operation(...ATOMIC_INTENT_REF_EDGES) }))),
      informed_by: Type.Optional(Type.Array(text)),
      review: Type.Optional(Type.String({ description: "Canonical urn:atomic:intent:<ULID> of the work to review" })),
      reviewer: Type.Optional(
        Type.String({ description: "Name of the independent human reviewer's local Atomic identity" }),
      ),
      view: Type.Optional(text),
      into: Type.Optional(text),
      change: Type.Optional(text),
      findings: Type.Optional(text),
      dry_run: Type.Optional(Type.Boolean()),
    }),
    sequential: true,
  },
  atomic_memory: {
    description: "Create, attest and validate a source-linked Atomic memory, or list, show or verify existing ones.",
    parameters: shape({
      operation: Type.Optional(operation("new", "list", "show", "verify")),
      memory_id: Type.Optional(text),
      limit,
      kind: Type.Optional(operation("decision", "lesson", "constraint", "preference", "context")),
      text: Type.Optional(text),
      derived_from: Type.Optional(Type.Array(text)),
      about: Type.Optional(Type.Array(text)),
    }),
    sequential: true,
  },
} as const

const MAX_ERROR_TEXT_CHARS = 500
const SLOW_STATUS_THRESHOLD_MS = 5000
const SLOW_STATUS_HINT =
  "atomic status took over 5s. Consider adding generated or vendor directories (such as node_modules/, dist/, .astro/) to .atomicignore to speed up status checks."

function boundErrorText(value: string | undefined, maxChars = MAX_ERROR_TEXT_CHARS): string | undefined {
  if (value === undefined) return undefined
  const trimmed = value.trim()
  if (trimmed.length === 0) return undefined
  return trimmed.length <= maxChars ? trimmed : `${trimmed.slice(0, maxChars - 14)}...[truncated]`
}

function isVcsStatusCall(tool: string, input: unknown): boolean {
  return (
    tool === "atomic_vcs" &&
    typeof input === "object" &&
    input !== null &&
    "operation" in input &&
    (input as { operation?: unknown }).operation === "status"
  )
}

function attachHint(result: unknown, hint: string): unknown {
  if (typeof result === "object" && result !== null && !Array.isArray(result)) {
    return { ...result, hint }
  }
  return { result: result ?? null, hint }
}

function hasSlowStatusHint(result: unknown): boolean {
  return (
    typeof result === "object" &&
    result !== null &&
    !Array.isArray(result) &&
    "slow_status_hint" in result &&
    typeof (result as { slow_status_hint?: unknown }).slow_status_hint === "string" &&
    (result as { slow_status_hint: string }).slow_status_hint.length > 0
  )
}

function isReadOnlyWorkspaceCall(tool: string, input: unknown): boolean {
  if (tool !== "atomic_workspace" || typeof input !== "object" || input === null || Array.isArray(input)) return false
  const op = (input as { operation?: unknown }).operation
  return op === "list" || op === "inspect"
}

function submittedIntentId(tool: string, input: unknown, assigned: string | undefined): string | undefined {
  if (tool !== "atomic_intent" || typeof input !== "object" || input === null) return undefined
  const { operation, intent_id } = input as { operation?: unknown; intent_id?: unknown }
  if (operation !== "submit_review") return undefined
  return typeof intent_id === "string" ? intent_id : assigned
}

export function registerAtomicTools(
  pi: SenpiExtensionAPI,
  session: {
    readonly mutationRefusal?: "unsupported_platform" | "version_unsupported" | "identity_missing"
    readonly resolve: (
      eventContext: unknown,
      signal?: AbortSignal,
    ) => Promise<{
      readonly scope: AtomicContextScope
      readonly operations: ReturnType<typeof createAtomicOperations>
      readonly ownedSandbox: boolean
    }>
    readonly saveAssignment: (intentId: string) => void
    readonly workspaceOperation?: Awaited<ReturnType<typeof registerAtomicWorkspaces>>["workspaceOperation"]
    /** Fires after `atomic_intent submit_review` succeeded, with the intent that left the session's hands. */
    readonly onIntentSubmitted?: (intentId: string, eventCtx: unknown) => Promise<void> | void
    readonly slowStatusThresholdMs?: number
  },
): void {
  const workspace = session.workspaceOperation
  const slowStatusThresholdMs = session.slowStatusThresholdMs ?? SLOW_STATUS_THRESHOLD_MS
  let slowStatusHintShown = false
  for (const [name, tool] of Object.entries({
    ...tools,
    atomic_workspace: {
      description:
        workspace === undefined
          ? "Discard an in-flight Atomic recording entry after verifying its session."
          : "List, inspect, promote, clean up, finalize a run view (finish_run), or open a remediation workspace (remediate) for an owned Atomic workspace, or discard an in-flight recording entry.",
      parameters:
        workspace === undefined
          ? recovery
          : shape({
              operation: Type.Union([recovery.properties.operation, atomicWorkspaceParameters.properties.operation]),
              recording_key: Type.Optional(recovery.properties.recording_key),
              workspace_id: atomicWorkspaceParameters.properties.workspace_id,
              run_id: atomicWorkspaceParameters.properties.run_id,
              workspace_ids: atomicWorkspaceParameters.properties.workspace_ids,
              remediates: atomicWorkspaceParameters.properties.remediates,
            }),
      sequential: true,
    },
  })) {
    if (session.mutationRefusal !== undefined && name === "atomic_sync") continue
    pi.registerTool({
      name,
      label: name,
      description: tool.description,
      parameters: tool.parameters,
      ...("sequential" in tool ? { executionMode: "sequential" } : {}),
      async execute(_id: string, input: unknown, signal: AbortSignal | undefined, _update: unknown, eventCtx: unknown) {
        try {
          if (
            session.mutationRefusal !== undefined &&
            !isReadOnlyWorkspaceCall(name, input) &&
            atomicOperationMutates(name, input)
          ) {
            throw new AtomicError(session.mutationRefusal, { operation: name, sideEffectsPossible: false })
          }
          if (
            name === "atomic_workspace" &&
            workspace !== undefined &&
            typeof input === "object" &&
            input !== null &&
            "operation" in input &&
            input.operation !== "discard_recording"
          )
            return await workspace(input, eventCtx)
          const { operations, scope, ownedSandbox } = await session.resolve(eventCtx, signal)
          const previous = operations.assignedIntent()
          const measureStatus = !slowStatusHintShown && isVcsStatusCall(name, input)
          const startedAt = measureStatus ? performance.now() : 0
          const rawResult = await operations.execute({ tool: name, input, scope, signal, ownedSandbox })
          let result: unknown = rawResult
          if (measureStatus) {
            if (hasSlowStatusHint(rawResult)) {
              slowStatusHintShown = true
            } else if (performance.now() - startedAt > slowStatusThresholdMs) {
              slowStatusHintShown = true
              result = attachHint(rawResult, SLOW_STATUS_HINT)
            }
          }
          const assigned = operations.assignedIntent()
          if (assigned !== undefined && assigned !== previous) session.saveAssignment(assigned)
          const submitted = submittedIntentId(name, input, assigned)
          if (submitted !== undefined) await session.onIntentSubmitted?.(submitted, eventCtx)
          return { content: [{ type: "text", text: JSON.stringify(result ?? null) }], details: result }
        } catch (error) {
          if (!(error instanceof AtomicError)) throw error
          const message = boundErrorText(error.message)
          const diagnostic = boundErrorText(error.diagnostic)
          const details = {
            code: error.code,
            operation: error.operation,
            recovery: error.recovery,
            ...(message !== undefined ? { message } : {}),
            ...(diagnostic !== undefined ? { diagnostic } : {}),
          }
          return { content: [{ type: "text", text: JSON.stringify(details) }], details, isError: true }
        }
      },
    })
  }
}
