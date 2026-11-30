import { randomUUID } from "node:crypto"
import { linkSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"

const UNREADABLE_LOCK_GRACE_MS = 5_000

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
    if (errorCode(error) === "EEXIST") return false
    throw error
  } finally {
    unlinkQuietly(staging)
  }
}

/**
 * Two processes can both judge one lock stale. Each moves the lock to its own tombstone, and only the one
 * whose tombstone still holds the judged content deletes it; the other restores the live lock it moved.
 */
function reclaimStaleLock(lockPath: string): boolean {
  const judged = readQuietly(lockPath)
  if (judged === null) return true
  const pid = parsePid(judged)
  if (pid === null ? !unreadableLockExpired(lockPath) : isProcessAlive(pid)) return false
  const tombstone = `${lockPath}.stale-${process.pid}-${randomUUID()}`
  try {
    renameSync(lockPath, tombstone)
  } catch (error) {
    if (errorCode(error) === "ENOENT") return true
    throw error
  }
  if (readQuietly(tombstone) === judged) {
    unlinkQuietly(tombstone)
    return true
  }
  try {
    linkSync(tombstone, lockPath)
  } catch (error) {
    if (errorCode(error) !== "EEXIST") throw error
  } finally {
    unlinkQuietly(tombstone)
  }
  return false
}

function releaseOwnLock(lockPath: string, content: string): void {
  if (readQuietly(lockPath) === content) unlinkQuietly(lockPath)
}

function unreadableLockExpired(lockPath: string): boolean {
  try {
    return Date.now() - statSync(lockPath).mtimeMs >= UNREADABLE_LOCK_GRACE_MS
  } catch (error) {
    if (errorCode(error) === "ENOENT") return true
    throw error
  }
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
