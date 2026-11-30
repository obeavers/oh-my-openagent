import { chmod, lstat } from "node:fs/promises"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { absent, directory, workspaceError, workspaceRoots } from "./workspace-paths"
import { openAtomicDatabase } from "./sqlite"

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
  const cancelled = () =>
    workspaceError("cancelled", "repository lock", "Repository mutation lock acquisition was cancelled.")

  return async function acquire(request: LockRequest): Promise<() => void> {
    if (request.signal?.aborted) throw cancelled()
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
    const db = await openAtomicDatabase(path)
    try {
      if (process.platform !== "win32") {
        try {
          await chmod(path, 0o600)
        } catch (error) {
          if (!absent(error)) throw error
        }
      }
      db.exec("PRAGMA busy_timeout = 0")
      const deadline = performance.now() + request.timeoutMs
      for (;;) {
        if (request.signal?.aborted) throw cancelled()
        try {
          // No row needs writing. Both runtimes hold the same SQLite RESERVED lock.
          db.exec("BEGIN IMMEDIATE")
          let released = false
          return () => {
            if (released) return
            released = true
            db.close()
          }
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
          try {
            await delay(Math.min(25, remaining), undefined, { signal: request.signal })
          } catch (delayError) {
            if (request.signal?.aborted) throw cancelled()
            throw delayError
          }
        }
      }
    } catch (error) {
      db.close()
      throw error
    }
  }
}
