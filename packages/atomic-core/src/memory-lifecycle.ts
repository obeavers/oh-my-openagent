import { randomUUID } from "node:crypto"
import { lstat, readFile, realpath, rename, rm, writeFile } from "node:fs/promises"
import { basename, dirname, join, resolve, sep } from "node:path"

import type { AtomicClient } from "./client"
import type { AtomicCallOptions } from "./client-runner"
import { AtomicError } from "./errors"

export const ATOMIC_MEMORY_STATUSES = ["active", "superseded", "retracted"] as const
export type AtomicMemoryStatus = (typeof ATOMIC_MEMORY_STATUSES)[number]

const MEMORY_ID = /^[0-9a-z]{26}$/
const STATUS_LINE = /^status: [^\r\n]*/m
const FRONTMATTER = /^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/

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

async function verifyVaultMemoryFile(repository: string, id: string, file: string): Promise<number> {
  const vaultDir = resolve(repository, ".vault")
  const memoryDir = resolve(vaultDir, "memory")
  const missing = () =>
    new AtomicError("command_failed", {
      operation: "memory status",
      sideEffectsPossible: false,
      message: `memory ${id} has no materialized vault file at ${join(".vault", "memory", `${id}.md`)}`,
    })
  const unsafe = (message: string) =>
    new AtomicError("unsafe_path", {
      operation: "memory status",
      sideEffectsPossible: false,
      message,
    })

  for (const dir of [vaultDir, memoryDir]) {
    let info: Awaited<ReturnType<typeof lstat>>
    try {
      info = await lstat(dir)
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") throw missing()
      throw error
    }
    if (info.isSymbolicLink() || !info.isDirectory()) {
      throw unsafe(`vault memory path ${dir} must be a real directory inside the repository`)
    }
  }
  let fileInfo: Awaited<ReturnType<typeof lstat>>
  try {
    fileInfo = await lstat(file)
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") throw missing()
    throw error
  }
  if (fileInfo.isSymbolicLink() || !fileInfo.isFile()) {
    throw unsafe(`memory file ${file} must be a regular file, not a symlink`)
  }
  const realRepo = await realpath(repository)
  const realDir = await realpath(memoryDir)
  if (realDir !== realRepo && !realDir.startsWith(`${realRepo}${sep}`)) {
    throw unsafe(`vault memory directory resolves outside the repository`)
  }
  return fileInfo.mode & 0o777
}

async function writeAtomicFile(file: string, content: string, mode: number): Promise<void> {
  const tmp = join(dirname(file), `.${basename(file)}.${randomUUID()}.tmp`)
  try {
    await writeFile(tmp, content, { encoding: "utf8", flag: "wx", mode: mode || 0o600 })
    await rename(tmp, file)
  } catch (error) {
    await rm(tmp, { force: true })
    throw error
  }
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
  const fileMode = await verifyVaultMemoryFile(repository, id, file)
  const source = await readFile(file, "utf8")
  const frontmatter = FRONTMATTER.exec(source)
  if (frontmatter === null || !STATUS_LINE.test(frontmatter[0])) {
    throw new AtomicError("invalid_response", {
      operation: "memory status",
      sideEffectsPossible: false,
      message: `memory ${id} has no status frontmatter`,
    })
  }
  const rewritten = frontmatter[0].replace(STATUS_LINE, `status: ${status}`) + source.slice(frontmatter[0].length)
  const changed = rewritten !== source
  if (changed) await writeAtomicFile(file, rewritten, fileMode)
  try {
    await client.vaultSync(call)
  } catch (error) {
    if (changed) {
      try {
        await writeAtomicFile(file, source, fileMode)
      } catch (rollbackError) {
        throw new AtomicError("operation_indeterminate", {
          operation: "memory status",
          sideEffectsPossible: true,
          message: `vault sync failed and rollback of memory ${id} did not complete`,
          diagnostic: String(rollbackError),
        })
      }
    }
    throw error
  }
  const shown = await client.memoryShow({ ...call, id })
  if (shown.status !== status) {
    throw new AtomicError("operation_indeterminate", {
      operation: "memory status",
      sideEffectsPossible: true,
      message: `memory ${id} reports status ${shown.status} after sync; expected ${status}`,
    })
  }
}
