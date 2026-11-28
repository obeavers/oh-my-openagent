import { Type, type TProperties } from "@sinclair/typebox"
import { AtomicError, type AtomicContextScope, type createAtomicOperations } from "@oh-my-opencode/atomic-core"
import type { SenpiExtensionAPI } from "../../extension/types"

const text = Type.String({ minLength: 1 })
const operation = (...names: readonly string[]) => Type.Union(names.map((name) => Type.Literal(name)))
const limit = Type.Optional(Type.Integer({ minimum: 1, maximum: 100 }))
const shape = <T extends TProperties>(value: T) =>
  Type.Object(value, { additionalProperties: false })

const tools = {
  atomic_vcs: {
    description: "Inspect Atomic repository status, diff, log or a recorded change.",
    parameters: shape({
      operation: operation("status", "diff", "log", "change"),
      limit,
      change_hash: Type.Optional(text),
    }),
  },
  atomic_query: {
    description: "Search the Atomic graph, find code, inspect file entities or follow a node's neighbors.",
    parameters: shape({
      operation: operation("search", "code", "entities", "neighbors"),
      query: Type.Optional(text),
      file_path: Type.Optional(text),
      node_id: Type.Optional(text),
      limit,
    }),
  },
  atomic_context: {
    description: "Retrieve bounded Atomic vault context as untrusted reference material.",
    parameters: shape({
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
    description: "Create, inspect, validate, attest, start or submit an Atomic intent for review.",
    parameters: shape({
      operation: operation("new", "list", "show", "validate", "attest", "start", "submit_review"),
      intent_id: Type.Optional(text),
      title: Type.Optional(text),
      kind: Type.Optional(operation("feature", "review", "bug", "chore", "remediation")),
    }),
    sequential: true,
  },
  atomic_memory: {
    description: "Create, attest and validate a source-linked Atomic memory.",
    parameters: shape({
      kind: operation("decision", "lesson", "constraint", "preference", "context"),
      text,
      derived_from: Type.Optional(Type.Array(text)),
      about: Type.Optional(Type.Array(text)),
    }),
    sequential: true,
  },
} as const

export function registerAtomicTools(pi: SenpiExtensionAPI, session: {
  readonly mutationRefusal?: "unsupported_platform" | "version_unsupported" | "identity_missing"
  readonly resolve: (eventContext: unknown, signal?: AbortSignal) => Promise<{
    readonly scope: AtomicContextScope
    readonly operations: ReturnType<typeof createAtomicOperations>
  }>
  readonly saveAssignment: (intentId: string) => void
}): void {
  for (const [name, tool] of Object.entries(tools)) {
    if (session.mutationRefusal !== undefined && (name === "atomic_memory" || name === "atomic_sync")) continue
    pi.registerTool({
      name,
      label: name,
      description: tool.description,
      parameters: tool.parameters,
      ...("sequential" in tool ? { executionMode: "sequential" } : {}),
      async execute(_id: string, input: unknown, signal: AbortSignal | undefined, _update: unknown, eventCtx: unknown) {
        try {
          if (session.mutationRefusal !== undefined && name === "atomic_intent" &&
            (typeof input !== "object" || input === null || !("operation" in input) ||
              !["list", "show", "validate"].some((operation) => operation === input.operation))) {
            throw new AtomicError(session.mutationRefusal, { operation: name, sideEffectsPossible: false })
          }
          const { operations, scope } = await session.resolve(eventCtx, signal)
          const previous = operations.assignedIntent()
          const result = await operations.execute({ tool: name, input, scope, signal })
          const assigned = operations.assignedIntent()
          if (assigned !== undefined && assigned !== previous) session.saveAssignment(assigned)
          return { content: [{ type: "text", text: JSON.stringify(result ?? null) }], details: result }
        } catch (error) {
          if (!(error instanceof AtomicError)) throw error
          const details = { code: error.code, operation: error.operation, recovery: error.recovery }
          return { content: [{ type: "text", text: JSON.stringify(details) }], details, isError: true }
        }
      },
    })
  }
}
