import { randomUUID } from "node:crypto"
import { linkSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"

const UNREADABLE_LOCK_GRACE_MS = 5_000
const RECLAIM_LOCK_STALE_MS = 5_000

export interface LockHandle {
  release(): void
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    if (error instanceof Error) return errorCode(error) === "EPERM"
    throw error
  }
}

export function readLockPid(lockPath: string): number | null {
  const content = readQuietly(lockPath)
  return content === null ? null : parsePid(content)
}

export function tryAcquireLock(lockPath: string, ownerPid: number = process.pid): LockHandle | null {
  mkdirSync(dirname(lockPath), { recursive: true })
  const content = `${ownerPid}\n${randomUUID()}\n`
  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (publishLockFile(lockPath, content)) return { release: () => releaseOwnLock(lockPath, content) }
    if (!reclaimStaleLock(lockPath)) return null
  }
  return null
}

function publishLockFile(lockPath: string, content: string): boolean {
  const staging = `${lockPath}.${process.pid}.${randomUUID()}.tmp`
  writeFileSync(staging, content, { mode: 0o600, flag: "wx" })
  try {
    linkSync(staging, lockPath)
    return true
  } catch (error) {
    if (errorCode(error) === "EEXIST" || isTransientWindowsFsError(error)) return false
    throw error
  } finally {
    unlinkQuietly(staging)
  }
}

/**
 * Stale-lock reclamation is serialized behind an atomic sibling guard so two processes cannot both move
 * the lock and expose a window where a third process acquires a newly created lock that the second process
 * then renames away. Inside the guard, staleness is re-checked against the current lock file before moving
 * it to a unique tombstone and verifying the judged content.
 */
function reclaimStaleLock(lockPath: string): boolean {
  const guardPath = `${lockPath}.reclaim`
  const guardContent = `${process.pid}\n${randomUUID()}\n`
  if (!acquireReclaimGuard(guardPath, guardContent)) return false
  try {
    const judged = readQuietly(lockPath)
    if (judged === null) return true
    const pid = parsePid(judged)
    if (pid === null ? !unreadableLockExpired(lockPath) : isProcessAlive(pid)) return false
    const tombstone = `${lockPath}.stale-${process.pid}-${randomUUID()}`
    try {
      renameSync(lockPath, tombstone)
    } catch (error) {
      if (errorCode(error) === "ENOENT") return true
      if (isTransientWindowsFsError(error)) return false
      throw error
    }
    if (readQuietly(tombstone) === judged) {
      unlinkQuietly(tombstone)
      return true
    }
    try {
      linkSync(tombstone, lockPath)
    } catch (error) {
      if (errorCode(error) !== "EEXIST" && !isTransientWindowsFsError(error)) throw error
    } finally {
      unlinkQuietly(tombstone)
    }
    return false
  } finally {
    releaseOwnLock(guardPath, guardContent)
  }
}

function acquireReclaimGuard(guardPath: string, content: string): boolean {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (publishLockFile(guardPath, content)) return true
    if (!evictStaleReclaimGuard(guardPath)) return false
  }
  return false
}

function evictStaleReclaimGuard(guardPath: string): boolean {
  const existing = readQuietly(guardPath)
  if (existing === null) return true
  const pid = parsePid(existing)
  const expired = lockOlderThan(guardPath, RECLAIM_LOCK_STALE_MS)
  if (!expired && (pid === null || isProcessAlive(pid))) return false
  const tombstone = `${guardPath}.stale-${process.pid}-${randomUUID()}`
  try {
    renameSync(guardPath, tombstone)
  } catch (error) {
    if (errorCode(error) === "ENOENT") return true
    if (isTransientWindowsFsError(error)) return false
    throw error
  }
  if (readQuietly(tombstone) === existing) {
    unlinkQuietly(tombstone)
    return true
  }
  try {
    linkSync(tombstone, guardPath)
  } catch (error) {
    if (errorCode(error) !== "EEXIST" && !isTransientWindowsFsError(error)) throw error
  } finally {
    unlinkQuietly(tombstone)
  }
  return false
}

function releaseOwnLock(lockPath: string, content: string): void {
  if (readQuietly(lockPath) === content) unlinkQuietly(lockPath)
}

function unreadableLockExpired(lockPath: string): boolean {
  return lockOlderThan(lockPath, UNREADABLE_LOCK_GRACE_MS)
}

function lockOlderThan(path: string, graceMs: number): boolean {
  try {
    return Date.now() - statSync(path).mtimeMs >= graceMs
  } catch (error) {
    if (errorCode(error) === "ENOENT") return true
    if (isTransientWindowsFsError(error)) return false
    throw error
  }
}

function isTransientWindowsFsError(error: unknown): boolean {
  if (process.platform !== "win32") return false
  const code = errorCode(error)
  return code === "EPERM" || code === "EACCES" || code === "EBUSY"
}

function parsePid(content: string): number | null {
  const pid = Number.parseInt(content.trim(), 10)
  return Number.isInteger(pid) ? pid : null
}

function readQuietly(path: string): string | null {
  try {
    return readFileSync(path, "utf8")
  } catch (error) {
    if (error instanceof Error) return null
    throw error
  }
}

export function unlinkQuietly(path: string): void {
  try {
    unlinkSync(path)
  } catch (error) {
    if (error instanceof Error) return
    throw error
  }
}

function errorCode(error: unknown): string | undefined {
  if (!error || typeof error !== "object" || !("code" in error)) return undefined
  const code = Reflect.get(error, "code")
  return typeof code === "string" ? code : undefined
}
