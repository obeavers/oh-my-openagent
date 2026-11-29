import { createAtomicWhyInjector } from "@oh-my-opencode/atomic-core"
import { Type } from "@sinclair/typebox"
import { Value } from "@sinclair/typebox/value"
import type { SenpiExtensionAPI } from "../../extension/types"
import { readAtomicSession } from "./session"

const call = Type.Object({ toolName: Type.String(), toolCallId: Type.String(), input: Type.Unknown() })
const result = Type.Object({ toolCallId: Type.String(), content: Type.Array(Type.Unknown()) })

export function registerSenpiWhyInjector(
  pi: SenpiExtensionAPI,
  options: Parameters<typeof createAtomicWhyInjector>[0] & {
    readonly cwd: string
    readonly repository: string
  },
) {
  const injector = createAtomicWhyInjector(options)
  const pending = new Map<string, string>()
  pi.on("tool_call", async (event, ctx) => {
    if (!Value.Check(call, event)) return
    const session = readAtomicSession(ctx)
    if (session === undefined || session.cwd !== options.cwd) return
    const card = await injector.before({
      sessionId: session.id,
      repository: options.repository,
      cwd: options.cwd,
      tool: event.toolName,
      input: event.input,
    })
    if (card !== undefined) pending.set(event.toolCallId, card)
  })
  pi.on("tool_result", (event) => {
    if (!Value.Check(result, event)) return undefined
    const card = pending.get(event.toolCallId)
    if (card === undefined) return undefined
    pending.delete(event.toolCallId)
    return { content: [{ type: "text", text: card }, ...event.content] }
  })
  pi.on("session_shutdown", (_event, ctx) => {
    const session = readAtomicSession(ctx)
    if (session !== undefined) injector.forget(session.id)
    pending.clear()
  })
}
