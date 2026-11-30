import { AtomicError } from "../../../../../atomic-core/src/index"

/** node:sqlite loads without a flag from Node.js 22.13; under Bun the journal uses bun:sqlite instead. */
export function supportsAtomicSqlite(versions: { readonly node: string; readonly bun?: string } = process.versions) {
  if (versions.bun !== undefined) return true
  const [major = 0, minor = 0] = versions.node.split(".").map(Number)
  return major > 22 || (major === 22 && minor >= 13)
}

export function unsupportedNodeError(): AtomicError {
  return new AtomicError("unsupported_capability", {
    operation: "Codex Atomic runtime",
    sideEffectsPossible: false,
    message: `Codex Atomic needs Node.js 22.13 or newer for node:sqlite; found Node.js ${process.versions.node}.`,
  })
}

/** Drops the SQLite ExperimentalWarning only; every other warning still reaches the handlers Node installed. */
export function filterSqliteExperimentalWarning(): void {
  const handlers = process.listeners("warning")
  process.removeAllListeners("warning")
  process.on("warning", (warning) => {
    if (warning.name === "ExperimentalWarning" && warning.message.startsWith("SQLite ")) return
    for (const handler of handlers) handler(warning)
  })
}
