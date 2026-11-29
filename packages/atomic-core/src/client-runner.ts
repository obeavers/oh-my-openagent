import { isAbsolute, win32 } from "node:path"

import type { AtomicCapability } from "./capabilities"
import { parseAtomicCliDiagnostic } from "./contracts"
import { AtomicError } from "./errors"
import { ATOMIC_OUTPUT_LIMIT_BYTES, type AtomicSpawn, type AtomicSpawnOutcome } from "./process"

const ATOMIC_READ_TIMEOUT_MS = 5000
export const ATOMIC_VAULT_MUTATION_TIMEOUT_MS = 30_000

export type AtomicCallOptions = {
  readonly cwd: string
  readonly signal?: AbortSignal
}

export type AtomicCommand = {
  readonly operation: string
  readonly args: readonly string[]
  readonly timeoutMs?: number
  readonly outputLimitBytes?: number
  readonly stdin?: string
} & (
  | {
      readonly mutation: false
      readonly capability?: AtomicCapability
      readonly acceptsReport?: (exitCode: number | null, stdout: string, stderr: string) => boolean
    }
  | { readonly mutation: true; readonly capability: AtomicCapability }
)

export type AtomicRunner = (command: AtomicCommand, call: AtomicCallOptions) => Promise<string>

export type AtomicRunnerOptions = {
  readonly executable: string
  readonly spawn: AtomicSpawn
  readonly environment: Readonly<Record<string, string>>
  readonly gate?: (capability: AtomicCapability) => Promise<boolean | undefined>
}

function stdoutOrThrow(outcome: AtomicSpawnOutcome, command: AtomicCommand): string {
  const context = { operation: command.operation, sideEffectsPossible: command.mutation }
  switch (outcome.kind) {
    case "exited": {
      const diagnostic = parseAtomicCliDiagnostic(outcome.stderr)
      if (outcome.exitCode === 3) {
        throw new AtomicError("not_repository", { ...context, sideEffectsPossible: false, diagnostic: outcome.stderr })
      }
      const reportExit =
        outcome.exitCode !== 0 &&
        diagnostic?.form !== "usage" &&
        !command.mutation &&
        command.acceptsReport?.(outcome.exitCode, outcome.stdout, outcome.stderr)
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

/** The single place a live Atomic operation is executed. */
export function createAtomicRunner(options: AtomicRunnerOptions): AtomicRunner {
  return async (command, call) => {
    function requireActiveCall() {
      if (call.signal?.aborted) {
        throw new AtomicError("cancelled", { operation: command.operation, sideEffectsPossible: false })
      }
    }
    requireActiveCall()
    if (command.capability !== undefined && options.gate) {
      const supported = await options.gate(command.capability)
      requireActiveCall()
      if (supported !== true) {
        throw new AtomicError("version_unsupported", {
          operation: command.operation,
          sideEffectsPossible: false,
          message: `atomic ${command.operation} requires the ${command.capability} capability`,
        })
      }
    }
    const outcome = await options.spawn({
      executable: options.executable,
      args: command.args,
      cwd: call.cwd,
      environment: options.environment,
      stdin: command.stdin,
      timeoutMs: command.timeoutMs ?? ATOMIC_READ_TIMEOUT_MS,
      signal: call.signal,
      outputLimitBytes: command.outputLimitBytes ?? ATOMIC_OUTPUT_LIMIT_BYTES,
    })
    return stdoutOrThrow(outcome, command)
  }
}

export function requireRepositoryRelativePath(path: string, operation: string): string {
  const segments = path.split(/[\\/]/)
  if (
    path.length === 0 ||
    path.includes("\0") ||
    isAbsolute(path) ||
    win32.isAbsolute(path) ||
    segments.includes("..")
  ) {
    throw new AtomicError("unsafe_path", {
      operation,
      sideEffectsPossible: false,
      message: `atomic ${operation} needs a repository-relative path without '..' segments`,
    })
  }
  return path
}
