import { AtomicError } from "@oh-my-opencode/atomic-core"
import { tool, type ToolDefinition } from "@opencode-ai/plugin"
import type { OpenCodeAtomicRuntime } from "./runtime"

const schema = tool.schema
const text = schema.string()
const list = schema.array(text)
const limit = schema.number().int().min(1).max(100).optional()

function failure(error: AtomicError) {
  return {
    error: {
      code: error.code, message: error.message, recovery: error.recovery, retryable: error.retryable,
      sideEffectsPossible: error.sideEffectsPossible, diagnostic: error.diagnostic,
    },
  }
}

export function createAtomicToolsRecord(runtime: OpenCodeAtomicRuntime, teamIsolationEnabled = false): Record<string, ToolDefinition> {
  function define(
    name: string,
    description: string,
    args: ToolDefinition["args"],
    mutates?: (input: Readonly<Record<string, unknown>>) => boolean,
  ): ToolDefinition {
    return tool({
      description, args,
      async execute(input, ctx) {
        if (runtime.kind === "uninitialized") return JSON.stringify(failure(runtime.error))
        try {
          const writes = mutates?.(input) === true
          if (writes) {
            if (runtime.mutationRefusal !== undefined) {
              throw new AtomicError(runtime.mutationRefusal, { operation: name, sideEffectsPossible: false })
            }
            await ctx.ask({ permission: name, patterns: [ctx.directory], always: [], metadata: {} })
          }
          const scope = await runtime.scope(ctx.directory, ctx.abort)
          const operations = await runtime.sessionOperations(ctx.sessionID)
          const previousIntent = operations.assignedIntent()
          const release = writes && (scope.workspace || (teamIsolationEnabled && runtime.workspaceActive))
            ? await (await runtime.workspaceService()).acquireRecordingLock({
                checkout: scope.repository, timeoutMs: 5000, signal: ctx.abort,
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
                ...failure(new AtomicError("operation_indeterminate", {
                  operation: "persist intent assignment", sideEffectsPossible: true,
                })),
              })
            }
          }
          if (result && typeof result === "object" && "error" in result && result.error instanceof AtomicError) {
            return JSON.stringify({ ...result, ...failure(result.error) })
          }
          return JSON.stringify(result ?? null)
        } catch (error) {
          if (!(error instanceof AtomicError)) throw error
          return JSON.stringify(failure(error))
        }
      },
    })
  }

  return {
    atomic_vcs: define("atomic_vcs", "Read Atomic status, diff, log or one recorded change.", {
      operation: schema.enum(["status", "diff", "log", "change"]), limit, change_hash: text.optional(),
    }),
    atomic_query: define("atomic_query", "Search or navigate the Atomic knowledge graph.", {
      operation: schema.enum(["search", "code", "entities", "neighbors"]),
      query: text.optional(), file_path: text.optional(), node_id: text.optional(), limit,
    }),
    atomic_context: define("atomic_context", "Retrieve untrusted reference material from the Atomic vault.", {
      query: text.optional(), intent_id: text.optional(), files: list.optional(),
      limit: schema.number().int().positive().optional(), budget_chars: schema.number().int().positive().optional(),
    }),
    atomic_sync: define("atomic_sync", "Synchronize the Atomic vault index.", {}, () => true),
    atomic_intent: define("atomic_intent", "Inspect or update Atomic vault intents.", {
      operation: schema.enum(["new", "show", "list", "validate", "attest", "start", "submit_review"]),
      title: text.optional(), intent_id: text.optional(),
      kind: schema.enum(["feature", "review", "bug", "chore", "remediation"]).optional(),
    }, ({ operation }) => operation !== "show" && operation !== "list" && operation !== "validate"),
    atomic_memory: define("atomic_memory", "Create and attest one Atomic vault memory.", {
      kind: schema.enum(["decision", "lesson", "constraint", "preference", "context"]), text,
      derived_from: list.optional(), about: list.optional(),
    }, () => true),
  }
}
