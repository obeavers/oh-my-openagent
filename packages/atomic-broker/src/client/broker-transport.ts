import * as z from "zod"
import { AtomicError, ATOMIC_READ_TIMEOUT_MS, type AtomicTransport } from "@oh-my-opencode/atomic-core"
import { ConnectionLost, type BrokerConnection } from "./broker-connection"
export function createBrokerTransport(connection: BrokerConnection, local: AtomicTransport): AtomicTransport {
  let warned = false
  return {
    kind: "broker",
    async execute(command, call) {
      // A report predicate is a function and cannot cross the wire; such a command is a read, which the daemon never gates.
      if (command.acceptsReport !== undefined) return local.execute(command, call)
      const request = async () =>
        z.object({ stdout: z.string() }).parse(
          await connection.request(
            "atomic/exec",
            { command, cwd: call.cwd },
            {
              timeoutMs: (command.timeoutMs ?? ATOMIC_READ_TIMEOUT_MS) + 2000,
              signal: call.signal,
              mutation: command.mutation,
            },
          ),
        ).stdout
      try {
        return await request()
      } catch (e) {
        if (e instanceof z.ZodError)
          throw new AtomicError("invalid_response", {
            operation: command.operation,
            sideEffectsPossible: command.mutation,
          })
        if (!(e instanceof ConnectionLost)) throw e
        if (!e.written) {
          if (!warned) {
            warned = true
            process.emitWarning("Atomic broker unreachable; executing this unwritten request locally.")
          }
          return local.execute(command, call)
        }
        if (command.mutation) throw e
        return request()
      }
    },
  }
}
