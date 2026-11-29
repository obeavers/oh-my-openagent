import { createHash, randomUUID } from "node:crypto"
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import * as z from "zod"

const LEDGER_LIMIT = 256
const Ledger = z.array(z.string()).max(LEDGER_LIMIT)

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

  async function read(): Promise<readonly string[]> {
    try {
      return Ledger.parse(JSON.parse(await readFile(path, "utf8")))
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return []
      throw error
    }
  }

  return {
    read,
    async append(added) {
      const ids = [...new Set([...(await read()), ...added])].slice(-LEDGER_LIMIT)
      await mkdir(directory, { recursive: true, mode: 0o700 })
      const temporary = join(directory, `${randomUUID()}.tmp`)
      try {
        await writeFile(temporary, JSON.stringify(ids), { flag: "wx", mode: 0o600 })
        await rename(temporary, path)
      } finally {
        await rm(temporary, { force: true })
      }
    },
  }
}
