import { createHash, randomUUID } from "node:crypto"
import { mkdir, open, readFile, rename, rm, stat, unlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import * as z from "zod"
import { AtomicError } from "./errors"

const LEDGER_LIMIT = 256
const LOCK_STALE_MS = 15_000
const LOCK_TIMEOUT_MS = 10_000
const LOCK_INITIAL_BACKOFF_MS = 10
const LOCK_MAX_BACKOFF_MS = 100
const Ledger = z.array(z.string()).max(LEDGER_LIMIT)

function isErrno(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code
}

async function clearStaleLock(lockPath: string): Promise<void> {
  try {
    const info = await stat(lockPath)
    if (Date.now() - info.mtimeMs < LOCK_STALE_MS) return
    await unlink(lockPath)
  } catch (error) {
    if (!isErrno(error, "ENOENT")) throw error
  }
}

async function acquireLedgerLock(lockPath: string): Promise<() => Promise<void>> {
  const deadline = performance.now() + LOCK_TIMEOUT_MS
  let backoffMs = LOCK_INITIAL_BACKOFF_MS
  for (;;) {
    try {
      const handle = await open(lockPath, "wx", 0o600)
      try {
        await handle.writeFile(JSON.stringify({ pid: process.pid, timestamp: Date.now() }), "utf8")
      } catch (writeError) {
        await handle.close().catch(() => undefined)
        await unlink(lockPath).catch(() => undefined)
        throw writeError
      }
      await handle.close()
      let released = false
      return async () => {
        if (released) return
        released = true
        try {
          await unlink(lockPath)
        } catch (error) {
          if (!isErrno(error, "ENOENT")) throw error
        }
      }
    } catch (error) {
      if (!isErrno(error, "EEXIST")) throw error
      await clearStaleLock(lockPath)
      const remaining = deadline - performance.now()
      if (remaining <= 0) {
        throw new AtomicError("lock_timeout", {
          operation: "op ledger append",
          sideEffectsPossible: false,
          message: "Timed out waiting for the Atomic op ledger lock.",
        })
      }
      const jitter = Math.floor(Math.random() * 5)
      await delay(Math.min(backoffMs + jitter, remaining))
      backoffMs = Math.min(backoffMs * 2, LOCK_MAX_BACKOFF_MS)
    }
  }
}

/**
 * The journal operations a session appended through `atomic_op`. Atomic 0.22.1 attributes an undo,
 * restore or materialize operation to a system actor, so this is the only record that they are the session's own.
 */
export type AtomicOpLedger = {
  read(): Promise<readonly string[]>
  append(ids: readonly string[]): Promise<void>
}

export function createMemoryOpLedger(): AtomicOpLedger {
  let ids: readonly string[] = []
  return {
    read: async () => ids,
    append: async (added) => {
      ids = [...new Set([...ids, ...added])].slice(-LEDGER_LIMIT)
    },
  }
}

export function openAtomicOpLedger(
  directory: string,
  key: { readonly repository: string; readonly sessionId: string },
): AtomicOpLedger {
  const name = createHash("sha256")
    .update(JSON.stringify([key.repository, key.sessionId]))
    .digest("hex")
  const path = join(directory, `${name}.json`)
  const lockPath = `${path}.lock`

  async function read(): Promise<readonly string[]> {
    try {
      return Ledger.parse(JSON.parse(await readFile(path, "utf8")))
    } catch (error) {
      if (isErrno(error, "ENOENT")) return []
      throw error
    }
  }

  return {
    read,
    async append(added) {
      await mkdir(directory, { recursive: true, mode: 0o700 })
      const release = await acquireLedgerLock(lockPath)
      try {
        const ids = [...new Set([...(await read()), ...added])].slice(-LEDGER_LIMIT)
        const temporary = join(directory, `${randomUUID()}.tmp`)
        try {
          await writeFile(temporary, JSON.stringify(ids), { flag: "wx", mode: 0o600 })
          await rename(temporary, path)
        } finally {
          await rm(temporary, { force: true })
        }
      } finally {
        await release()
      }
    },
  }
}
