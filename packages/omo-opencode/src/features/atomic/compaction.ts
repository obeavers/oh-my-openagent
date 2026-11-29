import { buildAtomicCompactionPacket } from "@oh-my-opencode/atomic-core"
import type { ActiveAtomicRuntime } from "./runtime"

export function createAtomicCompactionReader(
  runtime: ActiveAtomicRuntime,
  directoryFor: (sessionId: string) => Promise<string | undefined> | undefined,
) {
  return async (sessionId: string) => {
    const cwd = await directoryFor(sessionId)
    if (cwd === undefined) return undefined
    const policy = runtime.settings.context
    const signal = AbortSignal.timeout(policy.timeout_ms)
    const scope = await runtime.scope(cwd, signal)
    const operations = await runtime.sessionOperations(sessionId)
    const child = scope.workspace?.owner.child
    const workspaceIntent =
      child?.kind === "host-session" && child.session_path === sessionId ? scope.workspace?.work_item : undefined
    return buildAtomicCompactionPacket({
      client: runtime.ready.client,
      policy,
      scope,
      sessionId,
      harness: "opencode",
      intentId: workspaceIntent ?? operations.assignedIntent(),
      signal,
    })
  }
}
