import {
  ATOMIC_READ_TIMEOUT_MS,
  AtomicError,
  type AtomicCallOptions,
  type AtomicTransport,
  type AtomicTransportCommand,
} from "@oh-my-opencode/atomic-core"
import type { LibatomicAddon } from "./libatomic-loader"
import { executeNapiOperation } from "./napi-codecs"
import { parseNapiOperation } from "./napi-parsers"

const DEMOTE_AFTER_FAILURES = 3

function withinBudget<T>(work: Promise<T>, command: AtomicTransportCommand, call: AtomicCallOptions): Promise<T> {
  const context = { operation: command.operation, sideEffectsPossible: command.mutation }
  if (call.signal?.aborted === true) return Promise.reject(new AtomicError("cancelled", context))
  return new Promise((resolve, reject) => {
    const settle = (finish: () => void): void => {
      clearTimeout(timer)
      call.signal?.removeEventListener("abort", onAbort)
      finish()
    }
    const onAbort = (): void => settle(() => reject(new AtomicError("cancelled", context)))
    const timer = setTimeout(
      () => settle(() => reject(new AtomicError("timeout", context))),
      command.timeoutMs ?? ATOMIC_READ_TIMEOUT_MS,
    )
    call.signal?.addEventListener("abort", onAbort, { once: true })
    work.then(
      (value) => settle(() => resolve(value)),
      (error: unknown) => settle(() => reject(error)),
    )
  })
}

/**
 * Answers verified CLI-parity read-only operations inside this process within the command's time budget
 * and refuses every other operation with `unsupported_capability`.
 */
export function createLibatomicTransport(addon: LibatomicAddon): AtomicTransport {
  return {
    kind: "napi",
    execute(command, call) {
      const operation = parseNapiOperation(command)
      if (operation === undefined)
        return Promise.reject(
          new AtomicError("unsupported_capability", {
            operation: command.operation,
            sideEffectsPossible: false,
            message: `libatomic cannot answer atomic ${command.operation} with the CLI document`,
          }),
        )
      return withinBudget(executeNapiOperation(addon, call.cwd, operation), command, call)
    },
  }
}

/**
 * Answers in process only what libatomic answers with the CLI's own document, and sends every other
 * operation to the CLI transport. A request the CLI also rejects surfaces the CLI error. A request only
 * libatomic fails counts against it; after three in a row the transport stops using it.
 */
export function createNapiTransport(input: { addon: LibatomicAddon; cli: AtomicTransport }): {
  readonly transport: AtomicTransport
  readonly demotion: () => string | undefined
} {
  const inProcess = createLibatomicTransport(input.addon)
  let failures = 0
  let demotion: string | undefined
  const count = (operation: string, error: unknown): void => {
    failures += 1
    if (failures < DEMOTE_AFTER_FAILURES) return
    const message = error instanceof Error ? error.message : String(error)
    demotion = `in-process ${operation} failed ${failures} times in a row: ${message}`
  }
  return {
    demotion: () => demotion,
    transport: {
      kind: "napi",
      async execute(command, call) {
        if (demotion !== undefined || parseNapiOperation(command) === undefined) return input.cli.execute(command, call)
        let failure: unknown
        try {
          const stdout = await inProcess.execute(command, call)
          failures = 0
          return stdout
        } catch (error) {
          if (error instanceof AtomicError && error.code === "cancelled") throw error
          failure = error
        }
        if (failure instanceof AtomicError) {
          count(command.operation, failure)
          throw failure
        }
        const stdout = await input.cli.execute(command, call)
        count(command.operation, failure)
        return stdout
      },
    },
  }
}
