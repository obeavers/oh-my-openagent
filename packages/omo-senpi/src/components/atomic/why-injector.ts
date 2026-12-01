import { atomicEditPaths, createAtomicWhyInjector } from "@oh-my-opencode/atomic-core"
import { Type } from "@sinclair/typebox"
import { Value } from "@sinclair/typebox/value"
import type { SenpiExtensionAPI } from "../../extension/types"
import { isQuittingShutdown } from "./recording"
import { readAtomicSession } from "./session"

const READ_TOOLS = new Set(["read", "file_read"])
const READ_PATH_KEYS = ["filePath", "file_path", "path"] as const
const call = Type.Object({ toolName: Type.String(), toolCallId: Type.String(), input: Type.Unknown() })
const result = Type.Object({ toolCallId: Type.String(), content: Type.Array(Type.Unknown()) })
type PendingWhy = {
  readonly card: string | undefined
  readonly paths: readonly string[]
  readonly sessionId: string
}

function readToolPath(tool: string, input: unknown): string | undefined {
  if (!READ_TOOLS.has(tool.toLowerCase())) return undefined
  if (typeof input !== "object" || input === null) return undefined
  for (const key of READ_PATH_KEYS) {
    const value = (input as Record<string, unknown>)[key]
    if (typeof value === "string" && value.length > 0) return value
  }
  return undefined
}

export function registerSenpiWhyInjector(
  pi: SenpiExtensionAPI,
  options: Parameters<typeof createAtomicWhyInjector>[0] & {
    readonly cwd: string
    readonly repository: string
  },
) {
  const injector = createAtomicWhyInjector(options)
  const pending = new Map<string, PendingWhy>()
  pi.on("tool_call", async (event, ctx) => {
    if (!Value.Check(call, event)) return
    const session = readAtomicSession(ctx)
    if (session === undefined || session.cwd !== options.cwd) return
    const readPath = readToolPath(event.toolName, event.input)
    if (readPath !== undefined) {
      injector.warm({
        sessionId: session.id,
        repository: options.repository,
        cwd: options.cwd,
        path: readPath,
      })
      return
    }
    const paths = atomicEditPaths({
      repository: options.repository,
      cwd: options.cwd,
      tool: event.toolName,
      input: event.input,
    })
    const card = await injector.before({
      sessionId: session.id,
      repository: options.repository,
      cwd: options.cwd,
      tool: event.toolName,
      input: event.input,
    })
    if (card !== undefined || paths.length > 0) pending.set(event.toolCallId, { card, paths, sessionId: session.id })
  })
  pi.on("tool_result", (event) => {
    if (!Value.Check(result, event)) return undefined
    const entry = pending.get(event.toolCallId)
    if (entry === undefined) return undefined
    pending.delete(event.toolCallId)
    for (const path of entry.paths) injector.invalidate(path)
    if (entry.card === undefined) return undefined
    return { content: [{ type: "text", text: entry.card }, ...event.content] }
  })
  pi.on("session_shutdown", (event, ctx) => {
    const session = readAtomicSession(ctx)
    if (session !== undefined) injector.forget(session.id)
    if (isQuittingShutdown(event) || session === undefined) {
      pending.clear()
      return
    }
    for (const [toolCallId, entry] of pending) {
      if (entry.sessionId === session.id) pending.delete(toolCallId)
    }
  })
}
