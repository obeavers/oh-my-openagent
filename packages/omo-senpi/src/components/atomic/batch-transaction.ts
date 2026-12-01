import { AtomicError, atomicBatchRewriteKind, type createAtomicOperations } from "@oh-my-opencode/atomic-core"
import { Type } from "@sinclair/typebox"
import { Value } from "@sinclair/typebox/value"
import type { ComponentLogger, SenpiExtensionAPI } from "../../extension/types"
import { isQuittingShutdown } from "./recording"
import { readAtomicSession } from "./session"

const MARKER_TIMEOUT_MS = 5000
const SETTLE_TIMEOUT_MS = 30_000
const call = Type.Object({ toolName: Type.String(), toolCallId: Type.String(), input: Type.Unknown() })
const result = Type.Object({
  toolCallId: Type.String(),
  content: Type.Array(Type.Unknown()),
  isError: Type.Optional(Type.Boolean()),
})

type Operations = ReturnType<typeof createAtomicOperations>
type Settled = NonNullable<Awaited<ReturnType<Operations["batch"]["settle"]>>>
type OpenBatch = { readonly operations: Operations; readonly sessionId?: string }

function note(settled: Settled): string {
  if (settled.kind === "applied") {
    return `<atomic-op>A pre-op marker covers this batch (${settled.paths.length} paths). atomic_op undo reverts all of it in one step.</atomic-op>`
  }
  const leftover = settled.leftover.length === 0 ? "" : ` Left in place: ${settled.leftover.join(", ")}.`
  return `<atomic-op>The batch failed. ${settled.restored.length} paths were restored to their content before it ran.${leftover}</atomic-op>`
}

export function registerSenpiBatchTransactions(
  pi: Pick<SenpiExtensionAPI, "on">,
  options: {
    readonly cwd: string
    readonly logger: ComponentLogger
    readonly operations: (eventCtx: unknown) => Operations | undefined
  },
) {
  const open = new Map<string, OpenBatch>()
  const warn = (stage: string, error: unknown) =>
    options.logger.warn("Atomic batch transaction skipped", {
      stage,
      code: error instanceof AtomicError ? error.code : "unexpected_error",
    })

  pi.on("tool_call", async (event, ctx) => {
    if (!Value.Check(call, event)) return
    const kind = atomicBatchRewriteKind(event.toolName, event.input)
    const operations = kind === undefined ? undefined : options.operations(ctx)
    if (kind === undefined || operations === undefined) return
    try {
      const marker = { cwd: options.cwd, signal: AbortSignal.timeout(MARKER_TIMEOUT_MS) }
      await operations.batch.begin(marker, event.toolCallId, kind)
      const sessionId = readAtomicSession(ctx)?.id
      open.set(event.toolCallId, sessionId === undefined ? { operations } : { operations, sessionId })
    } catch (error) {
      warn("marker", error)
    }
  })
  pi.on("tool_result", async (event) => {
    if (!Value.Check(result, event)) return undefined
    const entry = open.get(event.toolCallId)
    if (entry === undefined) return undefined
    open.delete(event.toolCallId)
    try {
      const settled = await entry.operations.batch.settle(
        { cwd: options.cwd, signal: AbortSignal.timeout(SETTLE_TIMEOUT_MS) },
        event.toolCallId,
        event.isError === true ? "failed" : "applied",
      )
      return settled === undefined ? undefined : { content: [...event.content, { type: "text", text: note(settled) }] }
    } catch (error) {
      warn("settle", error)
      return undefined
    }
  })
  pi.on("session_shutdown", (event, ctx) => {
    const session = readAtomicSession(ctx)
    if (isQuittingShutdown(event) || session === undefined) {
      open.clear()
      return
    }
    for (const [toolCallId, entry] of open) {
      if (entry.sessionId === session.id) open.delete(toolCallId)
    }
  })
}
