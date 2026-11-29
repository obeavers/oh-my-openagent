import {
  ATOMIC_READ_TIMEOUT_MS,
  AtomicError,
  type AtomicCallOptions,
  type AtomicTransportCommand,
  type AtomicTransport,
} from "@oh-my-opencode/atomic-core"
import type { LibatomicAddon } from "./libatomic-loader"
import { lengthDelimitedField, readLengthDelimitedField } from "./protobuf-wire"

const RESOLVE_REPOSITORY = "/atomic.DaemonService/ResolveRepository"
const QUERY_GRAPH = "/atomic.KnowledgeService/QueryGraph"
const QUERY_PLAN_ARGS = ["query", "plan", "--json"]
const DEMOTE_AFTER_FAILURES = 3

/**
 * Runs `query plan` inside this process. Field numbers follow the 0.22.x contract: ResolveRepository
 * takes `path = 1` and answers `repository = 1`; QueryGraph takes `repository = 1` and `plan = 9`
 * (`plan_json = 1`) and answers `plan_result = 5`, the JSON document the CLI prints for `--json`.
 */
async function queryPlanInProcess(addon: LibatomicAddon, cwd: string, plan: string): Promise<string> {
  const resolved = await addon.call(RESOLVE_REPOSITORY, lengthDelimitedField(1, Buffer.from(cwd)))
  const repository = readLengthDelimitedField(resolved, 1)
  if (repository === undefined) throw new Error("libatomic resolved no repository reference")
  const query = lengthDelimitedField(9, lengthDelimitedField(1, Buffer.from(plan)))
  const reply = await addon.call(QUERY_GRAPH, Buffer.concat([lengthDelimitedField(1, repository), query]))
  const result = readLengthDelimitedField(reply, 5)
  if (result === undefined) throw new Error("libatomic returned no plan result")
  return result.toString("utf8")
}

function planOf(command: AtomicTransportCommand): string | undefined {
  const exact =
    command.operation === "query plan" &&
    command.args.length === QUERY_PLAN_ARGS.length &&
    command.args.every((arg, index) => arg === QUERY_PLAN_ARGS[index])
  return exact ? command.stdin : undefined
}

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

/** Answers `query plan` inside this process within the command's time budget and refuses every other operation. */
export function createLibatomicTransport(addon: LibatomicAddon): AtomicTransport {
  return {
    kind: "napi",
    execute(command, call) {
      const plan = planOf(command)
      if (plan === undefined)
        return Promise.reject(
          new AtomicError("unsupported_capability", {
            operation: command.operation,
            sideEffectsPossible: false,
            message: `libatomic cannot answer atomic ${command.operation} with the CLI document`,
          }),
        )
      return withinBudget(queryPlanInProcess(addon, call.cwd, plan), command, call)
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
        if (demotion !== undefined || planOf(command) === undefined) return input.cli.execute(command, call)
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
