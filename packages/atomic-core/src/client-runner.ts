import { isAbsolute, win32 } from "node:path"

import type { AtomicCapability } from "./capabilities"
import { AtomicError } from "./errors"
import type { AtomicCommand, AtomicCallOptions, AtomicTransport } from "./transport"
export type { AtomicCommand, AtomicCallOptions } from "./transport"
export const ATOMIC_VAULT_MUTATION_TIMEOUT_MS = 30_000
export type AtomicRunner = (command: AtomicCommand, call: AtomicCallOptions) => Promise<string>

export type AtomicRunnerOptions = {
  readonly transport: AtomicTransport
  readonly gate?: (capability: AtomicCapability) => Promise<boolean | undefined>
}

/** The single place an Atomic argv is admitted: a gated capability is probed before the command reaches the transport. */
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
    return options.transport.execute(command, call)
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
