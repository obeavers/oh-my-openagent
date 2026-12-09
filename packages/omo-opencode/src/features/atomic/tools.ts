import {
  ATOMIC_INTENT_REF_EDGES,
  AtomicError,
  atomicOperationMutates,
  atomicRecordingKeyPattern,
} from "@oh-my-opencode/atomic-core"
import { tool, type ToolDefinition } from "@opencode-ai/plugin"
import { createRuntimeAtomicDistillation, summarizeDistillationPlan } from "./distill"
import { atomicFailure, executeAtomicOperation } from "./operation-call"
import type { OpenCodeAtomicRuntime } from "./runtime"

const schema = tool.schema
const text = schema.string()
const list = schema.array(text)
const limit = schema.number().int().min(1).max(100).optional()
const recordingKey = text.regex(atomicRecordingKeyPattern).describe("The agent:id key reported by doctor.")

export function createAtomicToolsRecord(
  runtime: OpenCodeAtomicRuntime,
  teamIsolationEnabled = false,
  workspace?: ToolDefinition,
): Record<string, ToolDefinition> {
  function define(name: string, description: string, args: ToolDefinition["args"]): ToolDefinition {
    return tool({
      description,
      args,
      async execute(input, ctx) {
        if (runtime.kind === "uninitialized") return JSON.stringify(atomicFailure(runtime.error))
        const writes = atomicOperationMutates(name, input)
        if (writes) {
          if (runtime.mutationRefusal !== undefined) {
            const refusal = new AtomicError(runtime.mutationRefusal, { operation: name, sideEffectsPossible: false })
            return JSON.stringify(atomicFailure(refusal))
          }
          await ctx.ask({ permission: name, patterns: [ctx.directory], always: [], metadata: {} })
        }
        return executeAtomicOperation(runtime, {
          name,
          input,
          sessionID: ctx.sessionID,
          directory: ctx.directory,
          abort: ctx.abort,
          writes,
          teamIsolationEnabled,
        })
      },
    })
  }

  const recovery = define(
    "atomic_workspace",
    "Discard an in-flight Atomic recording entry after verifying its session.",
    {
      operation: schema.literal("discard_recording"),
      recording_key: recordingKey,
    },
  )
  return {
    atomic_workspace:
      workspace === undefined
        ? recovery
        : {
            description: `${workspace.description} ${recovery.description}`,
            args: {
              operation: schema.enum([
                "list",
                "inspect",
                "promote",
                "cleanup",
                "finish_run",
                "remediate",
                "discard_recording",
              ]),
              workspace_id: text.optional(),
              run_id: text.optional(),
              workspace_ids: list.optional(),
              remediates: text.optional(),
              recording_key: recordingKey.optional(),
            },
            execute: (input, ctx) =>
              input.operation === "discard_recording" ? recovery.execute(input, ctx) : workspace.execute(input, ctx),
          },
    atomic_vcs: define(
      "atomic_vcs",
      "Read Atomic status, diff, log, one recorded change with its provenance, signed change provenance (provenance), a view's review candidates, a semantic review/audit report (review), a triage review summary (triage), or a proposed pull request stack for a view (view_split, a dry run that creates nothing); or capture, verify or render Merkle-pinned QA evidence.",
      {
        operation: schema.enum([
          "status",
          "diff",
          "log",
          "change",
          "candidates",
          "review",
          "triage",
          "view_split",
          "provenance",
          "evidence_manifest",
          "evidence_verify",
          "evidence_render",
        ]),
        limit,
        change_hash: text.optional(),
        sign: schema.boolean().optional(),
        identity: text.optional(),
        view: text.optional(),
        from: text.optional(),
        to: text.optional(),
        into: text.optional(),
        intent: text.optional(),
        change: text.optional(),
        turn: text.optional(),
        findings: text.optional(),
        risk_profile: text.optional(),
        details: schema.boolean().optional(),
        html: schema.boolean().optional(),
        evidence_dir: text.describe("Repository-relative subdirectory under .omo/evidence/.").optional(),
        manifest: schema
          .object({
            view: text,
            view_state: text,
            change_hashes: list,
            files: schema.array(schema.object({ path: text, sha256: text })),
          })
          .optional(),
      },
    ),
    atomic_op: define(
      "atomic_op",
      "Read the Atomic operation journal (log, show), undo this session's last operation, or restore the state after one of this session's operations. Undo and restore refuse when another actor's operation sits above the target.",
      {
        operation: schema.enum(["log", "show", "undo", "restore"]),
        op_id: text.optional(),
        limit,
      },
    ),
    atomic_query: define(
      "atomic_query",
      "Search or navigate the Atomic knowledge graph, run SHACL validation (validate), or ask a grounded question (ask).",
      {
        operation: schema.enum(["search", "code", "entities", "neighbors", "callers", "plan", "validate", "ask"]),
        query: text.optional(),
        file_path: text.optional(),
        node_id: text.optional(),
        limit,
        path_filter: text.optional(),
        file_type: text.optional(),
        case_insensitive: schema.boolean().optional(),
        symbol: text.optional(),
        depth: schema.union([schema.literal(1), schema.literal(2)]).optional(),
        predicate: text.optional(),
        profile: schema.enum(["projection", "publication"]).optional(),
        shape: text.optional(),
        node: text.optional(),
        question: text.optional(),
        max_turns: schema.number().int().min(1).max(20).optional(),
        plan: schema
          .object({
            schema_version: schema.literal(1),
            steps: schema.array(
              schema
                .object({
                  type: schema.enum(["kg_search", "kg_neighbors", "patch_evidence"]),
                })
                .passthrough(),
            ),
          })
          .optional(),
      },
    ),
    atomic_why: define(
      "atomic_why",
      "Read recorded blame, change rationale and linked intents for a repository-relative path.",
      {
        path: text,
        line: schema.number().int().positive().optional(),
        symbol: text.optional(),
        sign: schema.boolean().optional(),
      },
    ),
    atomic_session: define(
      "atomic_session",
      "Read a session ledger, recorder status, or pending attestation summary.",
      {
        operation: schema.enum(["show", "status", "attest_summary"]),
        session_id: text.optional(),
        view: text.optional(),
        pending: text.optional(),
      },
    ),
    atomic_context: define(
      "atomic_context",
      "Search vault candidates, pull a trusted revision, or read goal summaries.",
      {
        operation: schema.enum(["search", "pull", "goal_summaries"]).optional(),
        path: text.optional(),
        revision: text.optional(),
        goal: text.optional(),
        query: text.optional(),
        intent_id: text.optional(),
        files: list.optional(),
        limit: schema.number().int().positive().optional(),
        budget_chars: schema.number().int().positive().optional(),
      },
    ),
    atomic_sync: define("atomic_sync", "Synchronize the Atomic vault index.", {}),
    atomic_intent: define(
      "atomic_intent",
      "Author or inspect Atomic intents, read intent dependency graphs, prepare an independent human review, or publish review findings (publish_review). Never signs.",
      {
        operation: schema.enum([
          "new",
          "author",
          "show",
          "list",
          "graph",
          "validate",
          "attest",
          "start",
          "submit_review",
          "review",
          "publish_review",
          "done",
          "delete",
          "link",
        ]),
        title: text.optional(),
        intent_id: text.optional(),
        max_nodes: schema.number().int().min(1).max(5000).optional(),
        kind: schema.enum(["feature", "review", "bug", "chore", "remediation"]).optional(),
        why: text.optional(),
        goal: text.optional(),
        criteria: list.optional(),
        tasks: schema
          .array(
            schema.object({
              text,
              criteria: schema.array(schema.number().int().positive()).describe("One-based criterion indices"),
              files: list,
            }),
          )
          .optional(),
        refs: schema.array(schema.object({ to: text, edge: schema.enum(ATOMIC_INTENT_REF_EDGES) })).optional(),
        informed_by: list.optional(),
        review: text.describe("Canonical urn:atomic:intent:<ULID> of the work to review").optional(),
        reviewer: text.describe("Name of the independent human reviewer's local Atomic identity").optional(),
        view: text.optional(),
        into: text.optional(),
        change: text.optional(),
        findings: text.optional(),
        dry_run: schema.boolean().optional(),
      },
    ),
    atomic_memory: define(
      "atomic_memory",
      "Create and attest one Atomic vault memory, or list, show or verify existing ones.",
      {
        operation: schema.enum(["new", "list", "show", "verify"]).optional(),
        memory_id: text.optional(),
        limit,
        kind: schema.enum(["decision", "lesson", "constraint", "preference", "context"]).optional(),
        text: text.optional(),
        derived_from: list.optional(),
        about: list.optional(),
      },
    ),
    atomic_distill: tool({
      description:
        "Plan or apply distillation of this repository's project notepad notes into the Atomic vault; personal memory never moves.",
      args: {
        operation: schema.enum(["plan", "apply"]),
        intent_id: text.optional(),
      },
      async execute(input, ctx) {
        if (runtime.kind === "uninitialized") return JSON.stringify(atomicFailure(runtime.error))
        const writes = atomicOperationMutates("atomic_distill", input)
        if (writes) {
          if (runtime.mutationRefusal !== undefined) {
            return JSON.stringify(
              atomicFailure(
                new AtomicError(runtime.mutationRefusal, { operation: "atomic_distill", sideEffectsPossible: false }),
              ),
            )
          }
          await ctx.ask({ permission: "atomic_distill", patterns: [ctx.directory], always: [], metadata: {} })
        }
        try {
          const scope = await runtime.scope(ctx.directory, ctx.abort)
          if (scope.workspace !== undefined) {
            throw new AtomicError("invalid_input", {
              operation: "atomic_distill",
              sideEffectsPossible: false,
              message: "Run atomic_distill from the canonical checkout.",
            })
          }
          const distillation = createRuntimeAtomicDistillation(runtime)
          const intentId =
            typeof input.intent_id === "string" && input.intent_id.trim() !== "" ? input.intent_id.trim() : undefined
          if (input.operation === "plan") {
            return JSON.stringify(summarizeDistillationPlan(await distillation.plan(ctx.sessionID, intentId)))
          }
          const release = runtime.workspaceActive
            ? await (
                await runtime.workspaceService()
              ).acquireRecordingLock({
                checkout: scope.repository,
                timeoutMs: 5000,
                signal: ctx.abort ?? AbortSignal.timeout(5000),
              })
            : undefined
          try {
            return JSON.stringify(await distillation.apply(ctx.sessionID, intentId))
          } finally {
            release?.()
          }
        } catch (error) {
          if (!(error instanceof AtomicError)) throw error
          return JSON.stringify(atomicFailure(error))
        }
      },
    }),
  }
}
