import { AtomicError, atomicOperationMutates } from "@oh-my-opencode/atomic-core"
import { tool, type ToolDefinition } from "@opencode-ai/plugin"
import { atomicFailure, executeAtomicOperation } from "./operation-call"
import type { OpenCodeAtomicRuntime } from "./runtime"

const schema = tool.schema
const text = schema.string()
const list = schema.array(text)
const limit = schema.number().int().min(1).max(100).optional()

export function createAtomicToolsRecord(
  runtime: OpenCodeAtomicRuntime,
  teamIsolationEnabled = false,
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

  return {
    atomic_vcs: define(
      "atomic_vcs",
      "Read Atomic status, diff, log, one recorded change with its provenance, a view's review candidates, or a proposed pull request stack for a view (view_split, a dry run that creates nothing).",
      {
        operation: schema.enum(["status", "diff", "log", "change", "candidates", "view_split"]),
        limit,
        change_hash: text.optional(),
        view: text.optional(),
        into: text.optional(),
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
    atomic_query: define("atomic_query", "Search or navigate the Atomic knowledge graph.", {
      operation: schema.enum(["search", "code", "entities", "neighbors", "callers", "plan"]),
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
    }),
    atomic_why: define(
      "atomic_why",
      "Read recorded blame, change rationale and linked intent for a repository-relative path.",
      {
        path: text,
        line: schema.number().int().positive().optional(),
        symbol: text.optional(),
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
    atomic_intent: define("atomic_intent", "Inspect or update Atomic vault intents.", {
      operation: schema.enum(["new", "show", "list", "validate", "attest", "start", "submit_review"]),
      title: text.optional(),
      intent_id: text.optional(),
      kind: schema.enum(["feature", "review", "bug", "chore", "remediation"]).optional(),
    }),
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
  }
}
