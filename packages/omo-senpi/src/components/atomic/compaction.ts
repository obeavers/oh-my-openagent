import { AtomicError, buildAtomicCompactionPacket } from "@oh-my-opencode/atomic-core"
import type { ComponentContext, SenpiExtensionAPI } from "../../extension/types"
import { fields } from "./recording"
import { readAtomicSession } from "./session"

type Packet = Parameters<typeof buildAtomicCompactionPacket>[0]

export function registerAtomicCompaction(
  pi: SenpiExtensionAPI,
  input: {
    readonly client: Packet["client"]
    readonly policy: Packet["policy"]
    readonly lifetime: AbortSignal | ((sessionId: string) => AbortSignal)
    readonly logger: ComponentContext["logger"]
    readonly resolve: (
      eventCtx: unknown,
      signal: AbortSignal,
    ) => Promise<{
      readonly scope: Packet["scope"]
      readonly operations: { assignedIntent(): string | undefined }
    }>
  },
) {
  const { client, policy, lifetime, resolve, logger } = input
  if (!policy.enabled) return
  pi.on("session_compact", async (event, eventCtx) => {
    if (fields(event).accepted !== true) return
    const session = readAtomicSession(eventCtx)
    if (session === undefined) return
    const sessionSignal = typeof lifetime === "function" ? lifetime(session.id) : lifetime
    if (sessionSignal.aborted) return
    const signal = AbortSignal.any([sessionSignal, AbortSignal.timeout(policy.timeout_ms)])
    try {
      const { scope, operations } = await resolve(eventCtx, signal)
      const packet = await buildAtomicCompactionPacket({
        client,
        policy,
        scope,
        signal,
        sessionId: session.id,
        harness: "senpi",
        intentId: operations.assignedIntent(),
      })
      if (packet !== undefined && !sessionSignal.aborted) {
        await pi.sendMessage(
          { customType: "omo-atomic:compaction", content: packet, display: false },
          { triggerTurn: false },
        )
      }
    } catch (error) {
      if (!(error instanceof AtomicError)) throw error
      logger.warn("Atomic compaction context skipped", { code: error.code })
    }
  })
}
