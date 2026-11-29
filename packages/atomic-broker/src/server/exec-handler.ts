import { AtomicError, type AtomicTransport, type AtomicTransportCommand } from "@oh-my-opencode/atomic-core"
import type { createCheckoutGate } from "./checkout-gate"
export function createExecHandler(input: {
  transport: AtomicTransport
  gate: ReturnType<typeof createCheckoutGate>
  dropScope: (checkout: string) => void
  dropContext: () => void
  dropProbe: () => void
}) {
  return async (command: AtomicTransportCommand, cwd: string, checkout: string, signal: AbortSignal) => {
    const release = command.mutation ? await input.gate(checkout, 5000, signal) : undefined
    let changed = command.mutation
    try {
      return { stdout: await input.transport.execute(command, { cwd, signal }) }
    } catch (e) {
      if (e instanceof AtomicError) {
        changed &&= e.sideEffectsPossible
        if (["binary_missing", "spawn_failed", "version_unsupported", "identity_missing"].includes(e.code))
          input.dropProbe()
      }
      throw e
    } finally {
      release?.()
      if (changed) {
        input.dropScope(checkout)
        if (
          /^(vault|intent|memory|insert|query enrich|op (?:undo|restore|rewind)|git import|agent hooks)/.test(
            command.operation,
          )
        )
          input.dropContext()
      }
    }
  }
}
