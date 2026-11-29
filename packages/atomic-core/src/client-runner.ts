import { isAbsolute, win32 } from "node:path"
import type { AtomicCompatibility } from "./contracts"
import { AtomicError } from "./errors"
import type { AtomicCommand, AtomicCallOptions, AtomicTransport } from "./transport"
export type { AtomicCommand, AtomicCallOptions } from "./transport"
export const ATOMIC_VAULT_MUTATION_TIMEOUT_MS = 30_000
export type AtomicRunner = (command: AtomicCommand, call: AtomicCallOptions) => Promise<string>

export type AtomicRunnerOptions = {
  readonly transport: AtomicTransport
  readonly compatibility: Exclude<AtomicCompatibility, "unsupported">
}

/** The single place an Atomic argv is executed. Mutations are refused unless the version is fully supported. */
export function createAtomicRunner(options: AtomicRunnerOptions): AtomicRunner {
  return async (command, call) => {
    if (command.mutation && options.compatibility !== "supported") {
      throw new AtomicError("version_unsupported", {
        operation: command.operation,
        sideEffectsPossible: false,
        message: `atomic ${command.operation} needs a supported 0.22.x release; this release is read-only`,
      })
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
