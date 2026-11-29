import { lstat } from "node:fs/promises"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { absent, directory, workspaceError, workspaceRoots } from "./workspace-paths"

type LockRequest = { readonly timeoutMs: number; readonly signal?: AbortSignal }

function busy(error: unknown): boolean {
  return (
    error instanceof Error &&
    (("errcode" in error && error.errcode === 5) || ("code" in error && error.code === "SQLITE_BUSY"))
  )
}

/** Take the team-state lock before this lock; never settle a recorder while holding it. */
export async function createAtomicMutationLock(input: { readonly home: string; readonly repository: string }) {
  const { lock } = await workspaceRoots(input)
  const path = join(lock, "mutation.sqlite")
  const { DatabaseSync } = await import("node:sqlite")

  return async function acquire(request: LockRequest): Promise<() => void> {
    await directory(lock)
    // Let SQLite own all file handles to its inode. Closing an unrelated fd
    // can drop this process's POSIX record locks while its transaction is live.
    try {
      const info = await lstat(path)
      if (!info.isFile() || info.nlink !== 1) {
        throw workspaceError("unsafe_path", "repository lock", "Invalid repository lock file.")
      }
    } catch (error) {
      if (!absent(error)) throw error
    }
    const db = new DatabaseSync(path)
    try {
      db.exec("PRAGMA busy_timeout = 0")
      const deadline = performance.now() + request.timeoutMs
      for (;;) {
        request.signal?.throwIfAborted()
        try {
          // No row needs writing. Both runtimes hold the same SQLite RESERVED lock.
          db.exec("BEGIN IMMEDIATE")
          return () => db.close()
        } catch (error) {
          if (!busy(error)) throw error
          const remaining = deadline - performance.now()
          if (remaining <= 0) {
            throw workspaceError(
              "lock_timeout",
              "repository lock",
              "Another writer holds the repository mutation lock.",
            )
          }
          await delay(Math.min(25, remaining), undefined, { signal: request.signal })
        }
      }
    } catch (error) {
      db.close()
      throw error
    }
  }
}
