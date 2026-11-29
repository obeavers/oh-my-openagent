import { parseAtomicCliDiagnostic } from "./contracts"
import { AtomicError } from "./errors"
import { ATOMIC_OUTPUT_LIMIT_BYTES, type AtomicSpawn, type AtomicSpawnOutcome } from "./process"
export const ATOMIC_READ_TIMEOUT_MS = 5000
export type AtomicCallOptions = {
  readonly cwd: string
  readonly signal?: AbortSignal
  readonly onSpawn?: (pid: number) => void
}

export type AtomicCommand = {
  readonly operation: string
  readonly args: readonly string[]
  readonly mutation: boolean
  readonly timeoutMs?: number
  readonly outputLimitBytes?: number
  readonly stdin?: string
}

export type AtomicProcessBinding = {
  readonly executable: string
  readonly spawn: AtomicSpawn
  readonly environment: Readonly<Record<string, string>>
}

export type AtomicTransportKind = "cli" | "broker" | "reactor" | "napi"
export type AtomicTransport = {
  readonly kind: AtomicTransportKind
  execute(command: AtomicCommand, call: AtomicCallOptions): Promise<string>
}
type FailureContext = { readonly operation: string; readonly sideEffectsPossible: boolean }

function stdoutOrThrow(outcome: AtomicSpawnOutcome, context: FailureContext): string {
  switch (outcome.kind) {
    case "exited": {
      const diagnostic = parseAtomicCliDiagnostic(outcome.stderr)
      if (outcome.exitCode === 3) {
        throw new AtomicError("not_repository", { ...context, sideEffectsPossible: false, diagnostic: outcome.stderr })
      }
      if (outcome.exitCode !== 0 || diagnostic?.form === "usage") {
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
      return stdoutOrThrow(outcome, { operation: command.operation, sideEffectsPossible: command.mutation })
    },
  }
}
