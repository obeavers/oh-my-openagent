import { readFile, writeFile } from "node:fs/promises"
import { join, resolve, sep } from "node:path"

import type { AtomicClient } from "./client"
import type { AtomicCallOptions } from "./client-runner"
import { AtomicError } from "./errors"

export const ATOMIC_MEMORY_STATUSES = ["active", "superseded", "retracted"] as const
export type AtomicMemoryStatus = (typeof ATOMIC_MEMORY_STATUSES)[number]

const MEMORY_ID = /^[0-9a-z]{26}$/
const STATUS_LINE = /^status: .*$/m
const FRONTMATTER = /^---\n[\s\S]*?\n---\n/

export type AtomicMemoryStatusTransition = AtomicCallOptions & {
  readonly repository: string
  readonly id: string
  readonly status: AtomicMemoryStatus
}

/** The vault file `memory new --json` reports for an id, resolved inside the repository only. */
function atomicMemoryFile(repository: string, id: string): string {
  if (!MEMORY_ID.test(id)) {
    throw new AtomicError("invalid_input", {
      operation: "memory status",
      sideEffectsPossible: false,
      message: `memory id ${JSON.stringify(id)} is not a vault memory ulid`,
    })
  }
  const file = resolve(repository, ".vault", "memory", `${id}.md`)
  if (!file.startsWith(`${resolve(repository)}${sep}`)) {
    throw new AtomicError("invalid_input", { operation: "memory status", sideEffectsPossible: false })
  }
  return file
}

/**
 * Atomic 0.22.1 has no `memory update`: a lifecycle change is the materialized frontmatter edit
 * plus `vault sync`, the same round trip the vault skill documents for intents. The new status is
 * confirmed through `memory show --json`; a mismatch is `operation_indeterminate` because the file
 * was already rewritten.
 */
export async function transitionAtomicMemoryStatus(
  client: Pick<AtomicClient, "vaultSync" | "memoryShow">,
  transition: AtomicMemoryStatusTransition,
): Promise<void> {
  const { repository, id, status, ...call } = transition
  const file = atomicMemoryFile(repository, id)
  let source: string
  try {
    source = await readFile(file, "utf8")
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      throw new AtomicError("command_failed", {
        operation: "memory status",
        sideEffectsPossible: false,
        message: `memory ${id} has no materialized vault file at ${join(".vault", "memory", `${id}.md`)}`,
      })
    }
    throw error
  }
  const frontmatter = FRONTMATTER.exec(source)
  if (frontmatter === null || !STATUS_LINE.test(frontmatter[0])) {
    throw new AtomicError("invalid_response", {
      operation: "memory status",
      sideEffectsPossible: false,
      message: `memory ${id} has no status frontmatter`,
    })
  }
  const rewritten = frontmatter[0].replace(STATUS_LINE, `status: ${status}`) + source.slice(frontmatter[0].length)
  if (rewritten !== source) await writeFile(file, rewritten, "utf8")
  await client.vaultSync(call)
  const shown = await client.memoryShow({ ...call, id })
  if (shown.status !== status) {
    throw new AtomicError("operation_indeterminate", {
      operation: "memory status",
      sideEffectsPossible: true,
      message: `memory ${id} reports status ${shown.status} after sync; expected ${status}`,
    })
  }
}
