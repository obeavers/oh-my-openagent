import { AtomicError, type AtomicTransport, type AtomicTransportCommand } from "@oh-my-opencode/atomic-core"
import type { createCheckoutGate } from "./checkout-gate"

function isSandboxOpenCommand(command: AtomicTransportCommand): boolean {
  return command.operation === "sandbox open" || (command.args[0] === "sandbox" && command.args[1] === "open")
}

async function resolveExecutionTransport(
  input: {
    readonly transport: AtomicTransport
    readonly resolveReactor?: (cwd: string) => Promise<AtomicTransport | undefined>
  },
  command: AtomicTransportCommand,
  cwd: string,
): Promise<AtomicTransport> {
  if (!isSandboxOpenCommand(command)) return input.transport
  if (input.resolveReactor !== undefined) {
    const reactor = await input.resolveReactor(cwd)
    if (reactor !== undefined) return reactor
  } else if (input.transport.kind === "reactor") {
    return input.transport
  }
  throw new AtomicError("unsupported_capability", {
    operation: "sandbox open",
    message: "Remote sandbox grants require an active Atomic reactor service.",
    sideEffectsPossible: false,
  })
}

export function createExecHandler(input: {
  transport: AtomicTransport
  resolveReactor?: (cwd: string) => Promise<AtomicTransport | undefined>
  gate: ReturnType<typeof createCheckoutGate>
  dropScope: (checkout: string) => void
  dropContext: () => void
  dropProbe: () => void
}) {
  return async (command: AtomicTransportCommand, cwd: string, checkout: string, signal: AbortSignal) => {
    const activeTransport = await resolveExecutionTransport(input, command, cwd)
    const release = command.mutation ? await input.gate(checkout, 5000, signal) : undefined
    let changed = command.mutation
    try {
      return { stdout: await activeTransport.execute(command, { cwd, signal }) }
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
