import { AtomicError, atomicOperationMutates, atomicRecordingKeyPattern } from "@oh-my-opencode/atomic-core"
import { tool, type ToolDefinition } from "@opencode-ai/plugin"
import type { OpenCodeAtomicRuntime } from "./runtime"

const schema = tool.schema
const text = schema.string()
const list = schema.array(text)
const limit = schema.number().int().min(1).max(100).optional()
const recordingKey = text.regex(atomicRecordingKeyPattern).describe("The agent:id key reported by doctor.")

export function atomicToolFailure(error: AtomicError) {
  return {
    error: {
      code: error.code,
      message: error.message,
      recovery: error.recovery,
      retryable: error.retryable,
      sideEffectsPossible: error.sideEffectsPossible,
      diagnostic: error.diagnostic,
    },
  }
}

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
        if (runtime.kind === "uninitialized") return JSON.stringify(atomicToolFailure(runtime.error))
        try {
          const writes = atomicOperationMutates(name, input)
          if (writes) {
            if (runtime.mutationRefusal !== undefined) {
              throw new AtomicError(runtime.mutationRefusal, { operation: name, sideEffectsPossible: false })
            }
            await ctx.ask({ permission: name, patterns: [ctx.directory], always: [], metadata: {} })
          }
          const scope = await runtime.scope(ctx.directory, ctx.abort)
          const operations = await runtime.sessionOperations(ctx.sessionID)
          const previousIntent = operations.assignedIntent()
          const release =
            writes && (scope.workspace || (teamIsolationEnabled && runtime.workspaceActive))
              ? await (
                  await runtime.workspaceService()
                ).acquireRecordingLock({
                  checkout: scope.repository,
                  timeoutMs: 5000,
                  signal: ctx.abort,
                })
              : undefined
          let result: Awaited<ReturnType<typeof operations.execute>>
          try {
            result = await operations.execute({ tool: name, input, scope, signal: ctx.abort })
          } finally {
            release?.()
          }
          const currentIntent = operations.assignedIntent()
          if (currentIntent !== undefined && currentIntent !== previousIntent) {
            try {
              await runtime.saveIntent(ctx.sessionID, currentIntent)
            } catch {
              return JSON.stringify({
                result,
                ...atomicToolFailure(
                  new AtomicError("operation_indeterminate", {
                    operation: "persist intent assignment",
                    sideEffectsPossible: true,
                  }),
                ),
              })
            }
          }
          if (result && typeof result === "object" && "error" in result && result.error instanceof AtomicError) {
            return JSON.stringify({ ...result, ...atomicToolFailure(result.error) })
          }
          return JSON.stringify(result ?? null)
        } catch (error) {
          if (!(error instanceof AtomicError)) throw error
          return JSON.stringify(atomicToolFailure(error))
        }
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
              operation: schema.enum(["inspect", "promote", "cleanup", "discard_recording"]),
              workspace_id: text.optional(),
              recording_key: recordingKey.optional(),
            },
            execute: (input, ctx) =>
              input.operation === "discard_recording" ? recovery.execute(input, ctx) : workspace.execute(input, ctx),
          },
    atomic_vcs: define(
      "atomic_vcs",
      "Read Atomic history and review candidates, or capture, verify or render Merkle-pinned QA evidence.",
      {
        operation: schema.enum([
          "status",
          "diff",
          "log",
          "change",
          "candidates",
          "evidence_manifest",
          "evidence_verify",
          "evidence_render",
        ]),
        limit,
        change_hash: text.optional(),
        view: text.optional(),
        into: text.optional(),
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
    atomic_intent: define(
      "atomic_intent",
      "Author or inspect Atomic intents, or prepare an independent human review. Never signs.",
      {
        operation: schema.enum([
          "new",
          "author",
          "show",
          "list",
          "validate",
          "attest",
          "start",
          "submit_review",
          "review",
          "done",
        ]),
        title: text.optional(),
        intent_id: text.optional(),
        kind: schema.enum(["feature", "review", "bug", "chore", "remediation"]).optional(),
        why: text.optional(),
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
        refs: schema.array(schema.object({ to: text, edge: text })).optional(),
        informed_by: list.optional(),
        review: text.describe("Canonical urn:atomic:intent:<ULID> of the work to review").optional(),
        reviewer: text.describe("Name of the independent human reviewer's local Atomic identity").optional(),
        view: text.optional(),
        into: text.optional(),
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
  }
}
