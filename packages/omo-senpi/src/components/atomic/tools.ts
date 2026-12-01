import { Type, type TProperties } from "@sinclair/typebox"
import {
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
      "Inspect Atomic status, diff, log, a recorded change with its provenance, signed change provenance (provenance), a view's review candidates, a triage review summary (triage), or a proposed pull request stack for a view (view_split, a dry run that creates nothing); or capture, verify or render Merkle-pinned QA evidence.",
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
      "Author or inspect Atomic intents, read intent dependency graphs, or prepare an independent human review. Never signs.",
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
      ),
      intent_id: Type.Optional(text),
      max_nodes: Type.Optional(Type.Integer({ minimum: 1, maximum: 5000 })),
      title: Type.Optional(text),
      kind: Type.Optional(operation("feature", "review", "bug", "chore", "remediation")),
      why: Type.Optional(text),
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
      refs: Type.Optional(Type.Array(shape({ to: text, edge: text }))),
      informed_by: Type.Optional(Type.Array(text)),
      review: Type.Optional(Type.String({ description: "Canonical urn:atomic:intent:<ULID> of the work to review" })),
      reviewer: Type.Optional(
        Type.String({ description: "Name of the independent human reviewer's local Atomic identity" }),
      ),
      view: Type.Optional(text),
      into: Type.Optional(text),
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
  },
): void {
  const workspace = session.workspaceOperation
  for (const [name, tool] of Object.entries({
    ...tools,
    atomic_workspace: {
      description:
        workspace === undefined
          ? "Discard an in-flight Atomic recording entry after verifying its session."
          : "Inspect, promote, clean up, finalize a run view (finish_run), or open a remediation workspace (remediate) for an owned Atomic workspace, or discard an in-flight recording entry.",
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
          if (session.mutationRefusal !== undefined && atomicOperationMutates(name, input)) {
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
          const result = await operations.execute({ tool: name, input, scope, signal, ownedSandbox })
          const assigned = operations.assignedIntent()
          if (assigned !== undefined && assigned !== previous) session.saveAssignment(assigned)
          const submitted = submittedIntentId(name, input, assigned)
          if (submitted !== undefined) await session.onIntentSubmitted?.(submitted, eventCtx)
          return { content: [{ type: "text", text: JSON.stringify(result ?? null) }], details: result }
        } catch (error) {
          if (!(error instanceof AtomicError)) throw error
          const evidence = error.code === "evidence_view_drift" || error.code === "evidence_artifact_drift"
          const details = {
            code: error.code,
            operation: error.operation,
            recovery: error.recovery,
            ...(evidence ? { message: error.message } : {}),
          }
          return { content: [{ type: "text", text: JSON.stringify(details) }], details, isError: true }
        }
      },
    })
  }
}
