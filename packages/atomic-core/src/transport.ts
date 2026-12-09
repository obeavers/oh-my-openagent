import { setTimeout as delay } from "node:timers/promises"
import type { AtomicCapability } from "./capabilities"
import { parseAtomicCliDiagnostic } from "./contracts"
import { AtomicError } from "./errors"
import { ATOMIC_OUTPUT_LIMIT_BYTES, type AtomicSpawn, type AtomicSpawnOutcome } from "./process"
export const ATOMIC_READ_TIMEOUT_MS = 15_000
export const ATOMIC_STATUS_TIMEOUT_MS = 30_000
export type AtomicCallOptions = {
  readonly cwd: string
  readonly signal?: AbortSignal
  readonly onSpawn?: (pid: number) => void
}

type AtomicArgv = {
  readonly operation: string
  readonly args: readonly string[]
  readonly timeoutMs?: number
  readonly outputLimitBytes?: number
  readonly stdin?: string
}
type AcceptsReport = (exitCode: number | null, stdout: string, stderr: string) => boolean

/** What a caller asks the runner for: a mutation always names the capability it needs. */
export type AtomicCommand = AtomicArgv &
  (
    | {
        readonly mutation: false
        readonly capability?: AtomicCapability
        readonly acceptsReport?: AcceptsReport
        readonly acceptedExitCodes?: readonly number[]
      }
    | { readonly mutation: true; readonly capability: AtomicCapability }
  )

/** What a transport executes once the runner admitted it. Serializable acceptedExitCodes can cross the broker wire. */
export type AtomicTransportCommand = AtomicArgv & {
  readonly mutation: boolean
  readonly acceptsReport?: AcceptsReport
  readonly acceptedExitCodes?: readonly number[]
}

export type AtomicProcessBinding = {
  readonly executable: string
  readonly spawn: AtomicSpawn
  readonly environment: Readonly<Record<string, string>>
}

export type AtomicTransportKind = "cli" | "broker" | "reactor" | "napi"
export type AtomicTransport = {
  readonly kind: AtomicTransportKind
  execute(command: AtomicTransportCommand, call: AtomicCallOptions): Promise<string>
}
// Exit 3 is Atomic's general refusal code (an unknown view, a non-reversible operation, a held lock).
const NOT_REPOSITORY = /Not in an Atomic repository/
const SPAN_MIGRATION_REQUIRED =
  /migrate-spans|legacy v2 span|schema.?5.*span|span.*schema.?5|native span recording.*required/i
// Atomic opens its store exclusively, so a command that overlaps another one (a recorder hook, a second tool)
// is refused before it does any work: exit 3 for reads, exit 128 with atomic:REPOSITORY for writes. That
// refusal is safe to retry for reads and mutations alike.
const STORE_BUSY = /Database already open|held by another process; retry the operation/
const STORE_BUSY_RETRY_MS = 3000

function stdoutOrThrow(outcome: AtomicSpawnOutcome, command: AtomicTransportCommand): string {
  const context = { operation: command.operation, sideEffectsPossible: command.mutation }
  switch (outcome.kind) {
    case "exited": {
      const diagnostic = parseAtomicCliDiagnostic(outcome.stderr)
      if (outcome.exitCode === 3 && NOT_REPOSITORY.test(outcome.stderr)) {
        throw new AtomicError("not_repository", { ...context, sideEffectsPossible: false, diagnostic: outcome.stderr })
      }
      if (outcome.exitCode !== 0 && SPAN_MIGRATION_REQUIRED.test(outcome.stderr)) {
        throw new AtomicError("span_migration_required", {
          ...context,
          sideEffectsPossible: false,
          diagnostic: outcome.stderr,
        })
      }
      const reportExit =
        outcome.exitCode !== 0 &&
        outcome.exitCode !== null &&
        diagnostic?.form !== "usage" &&
        !command.mutation &&
        ((command.acceptedExitCodes?.includes(outcome.exitCode) ?? false) ||
          (command.acceptsReport?.(outcome.exitCode, outcome.stdout, outcome.stderr) ?? false))
      if ((outcome.exitCode !== 0 && !reportExit) || diagnostic?.form === "usage") {
        const cliCode = diagnostic !== undefined && diagnostic.form !== "message" ? ` ${diagnostic.code}` : ""
        throw new AtomicError("command_failed", {
          ...context,
          message: `atomic ${context.operation} failed with exit ${outcome.exitCode}${cliCode}`,
          diagnostic: outcome.stderr,
        })
      }
      return outcome.stdout
    }
    case "spawn_failed":
      throw new AtomicError(outcome.errorCode === "ENOENT" ? "binary_missing" : "spawn_failed", {
        operation: context.operation,
        sideEffectsPossible: false,
        diagnostic: outcome.message,
      })
    case "timeout":
      throw new AtomicError("timeout", context)
    case "cancelled":
      throw new AtomicError("cancelled", context)
    case "output_limit":
      throw new AtomicError("output_limit", { ...context, diagnostic: `${outcome.stream} exceeded its byte limit` })
    case "signaled":
      throw new AtomicError("command_failed", { ...context, diagnostic: `terminated by ${outcome.signal}` })
    default: {
      const unreachable: never = outcome
      return unreachable
    }
  }
}

export function createCliTransport(options: AtomicProcessBinding): AtomicTransport {
  return {
    kind: "cli",
    async execute(command, call) {
      const deadline = performance.now() + STORE_BUSY_RETRY_MS
      for (let backoffMs = 25; ; backoffMs = Math.min(backoffMs * 2, 200)) {
        const outcome = await options.spawn({
          executable: options.executable,
          args: command.args,
          cwd: call.cwd,
          environment: options.environment,
          stdin: command.stdin,
          timeoutMs: command.timeoutMs ?? ATOMIC_READ_TIMEOUT_MS,
          signal: call.signal,
          onSpawn: call.onSpawn,
          outputLimitBytes: command.outputLimitBytes ?? ATOMIC_OUTPUT_LIMIT_BYTES,
        })
        if (outcome.kind !== "exited" || outcome.exitCode === 0 || !STORE_BUSY.test(outcome.stderr)) {
          return stdoutOrThrow(outcome, command)
        }
        if (call.signal?.aborted || performance.now() + backoffMs >= deadline) {
          throw new AtomicError("lock_timeout", {
            operation: command.operation,
            sideEffectsPossible: false,
            diagnostic: outcome.stderr,
          })
        }
        await delay(backoffMs)
      }
    },
  }
}
