import { AtomicError, atomicBatchRewriteKind } from "@oh-my-opencode/atomic-core"
import { log } from "../../shared/logger"
import type { ActiveAtomicRuntime } from "./runtime"

const MARKER_TIMEOUT_MS = 5000
const SETTLE_TIMEOUT_MS = 30_000

type ToolCall = { readonly tool: string; readonly sessionID: string; readonly callID: string }
type Settled = Awaited<ReturnType<Awaited<ReturnType<ActiveAtomicRuntime["sessionOperations"]>>["batch"]["settle"]>>

function note(result: NonNullable<Settled>): string {
  if (result.kind === "applied") {
    return `\n\n<atomic-op>A pre-op marker covers this batch (${result.paths.length} paths). atomic_op undo reverts all of it in one step.</atomic-op>`
  }
  const leftover = result.leftover.length === 0 ? "" : ` Left in place: ${result.leftover.join(", ")}.`
  return `\n\n<atomic-op>The batch failed. ${result.restored.length} paths were restored to their content before it ran.${leftover}</atomic-op>`
}

/** Native tools hand the hook `{ output, metadata }`; MCP tools hand it the raw `{ content, isError }` call result. */
type ToolResult = { output?: string; metadata?: unknown; content?: unknown; isError?: unknown }

function toolFailed(result: ToolResult): boolean {
  if (result.isError === true) return true
  const { metadata } = result
  if (typeof metadata !== "object" || metadata === null || !("exit" in metadata)) return false
  return typeof metadata.exit === "number" && metadata.exit !== 0
}

function appendNote(result: ToolResult, text: string) {
  if (Array.isArray(result.content)) result.content.push({ type: "text", text })
  else if (typeof result.output === "string") result.output += text
}

export function createOpenCodeBatchTransactions(
  runtime: Pick<ActiveAtomicRuntime, "sessionOperations" | "mutationRefusal">,
  directoryFor: (sessionId: string) => Promise<string | undefined>,
) {
  const open = new Map<string, { readonly sessionID: string; readonly cwd: string }>()

  async function settle(callID: string, outcome: "applied" | "failed"): Promise<Settled> {
    const marker = open.get(callID)
    if (marker === undefined) return undefined
    open.delete(callID)
    try {
      const operations = await runtime.sessionOperations(marker.sessionID)
      const call = { cwd: marker.cwd, signal: AbortSignal.timeout(SETTLE_TIMEOUT_MS) }
      return await operations.batch.settle(call, callID, outcome)
    } catch (error) {
      log("[atomic] batch transaction settle failed", {
        callID,
        code: error instanceof AtomicError ? error.code : "unexpected_error",
      })
      return undefined
    }
  }

  return {
    async before(input: ToolCall, args: unknown): Promise<void> {
      const kind = atomicBatchRewriteKind(input.tool, args)
      if (kind === undefined || !input.callID || runtime.mutationRefusal !== undefined) return
      const cwd = await directoryFor(input.sessionID)
      if (cwd === undefined) return
      try {
        const operations = await runtime.sessionOperations(input.sessionID)
        await operations.batch.begin({ cwd, signal: AbortSignal.timeout(MARKER_TIMEOUT_MS) }, input.callID, kind)
        open.set(input.callID, { sessionID: input.sessionID, cwd })
      } catch (error) {
        log("[atomic] batch transaction marker failed", {
          callID: input.callID,
          code: error instanceof AtomicError ? error.code : "unexpected_error",
        })
      }
    },
    async after(input: ToolCall, output: ToolResult): Promise<void> {
      const result = await settle(input.callID, toolFailed(output) ? "failed" : "applied")
      if (result !== undefined) appendNote(output, note(result))
    },
    failed: (callID: string) => settle(callID, "failed"),
  }
}
