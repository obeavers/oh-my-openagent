import { createHash, randomUUID } from "node:crypto"
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { isAbsolute, join, resolve } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import * as z from "zod"

import { AtomicError } from "../../../../../atomic-core/src/index"

const stateSchema = z.strictObject({
  cwd: z.string(),
  repository: z.string(),
  recording: z.enum([
    "disabled",
    "external",
    "unavailable",
    "recording_owner_conflict",
    "recording_owner_unknown",
    "omo",
  ]),
  ended: z.boolean(),
  compacted: z.boolean().optional(),
  intent: z.string().optional(),
  seen: z.array(z.string()).max(256),
  edited: z.array(z.string()).max(8).optional(),
  cached: z.object({ key: z.string() }).optional(),
  enriched: z.array(z.string()).max(256).optional(),
})
export type SessionState = z.infer<typeof stateSchema>

export function errorCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code
}

export function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex")
}

export async function writePrivate(path: string, payload: string): Promise<void> {
  const temporary = `${path}.${randomUUID()}.tmp`
  try {
    await writeFile(temporary, payload, { mode: 0o600, flag: "wx" })
    await rename(temporary, path)
  } finally {
    await rm(temporary, { force: true })
  }
}

export function codexAtomicStateRoot(): string {
  const override = process.env["CODEX_HOME"]
  const home = override && isAbsolute(override) ? override : join(homedir(), ".codex")
  return resolve(home, "omo-atomic")
}

export function sessionRoot(sessionId: string): string {
  return join(codexAtomicStateRoot(), digest(sessionId))
}

const LOCK_STALE_MS = 30_000
const LOCK_ORPHAN_MS = 5_000
const RM_LOCK_OPTIONS = { recursive: true, force: true, maxRetries: 10, retryDelay: 10 } as const
const lockOwnerSchema = z.object({
  pid: z.number().int().positive(),
  at: z.number(),
})

function isTransientLockError(error: unknown): boolean {
  return (
    process.platform === "win32" &&
    (errorCode(error, "EPERM") || errorCode(error, "EACCES") || errorCode(error, "EBUSY"))
  )
}

function isProcessDead(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return false
  } catch (error) {
    return errorCode(error, "ESRCH")
  }
}

async function readLockOwner(ownerPath: string): Promise<string | undefined> {
  try {
    return await readFile(ownerPath, "utf8")
  } catch (error) {
    if (errorCode(error, "ENOENT") || errorCode(error, "ENOTDIR") || isTransientLockError(error)) return undefined
    throw error
  }
}

function parseLockOwner(text: string) {
  try {
    return lockOwnerSchema.safeParse(JSON.parse(text))
  } catch (error) {
    if (error instanceof SyntaxError) return undefined
    throw error
  }
}

async function modifiedAgo(path: string): Promise<number | undefined> {
  const info = await stat(path).catch((error: unknown) => {
    if (errorCode(error, "ENOENT") || isTransientLockError(error)) return undefined
    throw error
  })
  return info === undefined ? undefined : Date.now() - info.mtimeMs
}

async function isStaleLock(lock: string, ownerPath: string): Promise<boolean> {
  const age = await modifiedAgo(lock)
  if (age === undefined) return false
  const owner = await readLockOwner(ownerPath)
  const parsed = owner === undefined ? undefined : parseLockOwner(owner)
  if (parsed?.success) return isProcessDead(parsed.data.pid) || Date.now() - parsed.data.at > LOCK_STALE_MS
  return age > LOCK_ORPHAN_MS
}

/**
 * Recovery runs under a short-lived guard and re-checks staleness inside it, so a recoverer acting on an
 * outdated judgment cannot remove a lock another process acquired meanwhile. The stale lock moves to a unique
 * tombstone before removal, which frees the lock name in one step. A guard left by a killed recoverer expires
 * after LOCK_ORPHAN_MS because recovery itself takes milliseconds.
 */
async function reclaimStaleLock(lock: string, ownerPath: string): Promise<boolean> {
  const guard = `${lock}.reclaim`
  try {
    await mkdir(guard, { mode: 0o700 })
  } catch (error) {
    if (!errorCode(error, "EEXIST") && !isTransientLockError(error)) throw error
    if (errorCode(error, "EEXIST") && ((await modifiedAgo(guard)) ?? 0) > LOCK_ORPHAN_MS) {
      await rm(guard, RM_LOCK_OPTIONS)
    }
    return false
  }
  try {
    if (!(await isStaleLock(lock, ownerPath))) return false
    const tombstone = `${lock}.stale-${randomUUID()}`
    try {
      await rename(lock, tombstone)
    } catch (error) {
      if (errorCode(error, "ENOENT")) return true
      if (isTransientLockError(error)) return false
      throw error
    }
    await rm(tombstone, RM_LOCK_OPTIONS)
    return true
  } finally {
    await rm(guard, RM_LOCK_OPTIONS)
  }
}

export async function withSession<T>(
  sessionId: string,
  run: (store: {
    readonly contextPath: string
    readonly read: () => Promise<SessionState | undefined>
    readonly save: (state: SessionState) => Promise<void>
    readonly clearContext: () => Promise<void>
  }) => Promise<T>,
): Promise<T> {
  const root = sessionRoot(sessionId)
  await mkdir(root, { recursive: true, mode: 0o700 })
  const lock = join(root, "lock")
  const ownerPath = join(lock, "owner.json")
  const owner = JSON.stringify({ pid: process.pid, at: Date.now(), token: randomUUID() })
  const deadline = performance.now() + 2000
  for (;;) {
    try {
      await mkdir(lock, { mode: 0o700 })
      try {
        await writeFile(ownerPath, owner, { mode: 0o600, flag: "wx" })
      } catch (error) {
        if (!errorCode(error, "EEXIST")) await rm(lock, RM_LOCK_OPTIONS)
        throw error
      }
      break
    } catch (error) {
      if (!errorCode(error, "EEXIST") && !isTransientLockError(error)) throw error
      if (
        errorCode(error, "EEXIST") &&
        (await isStaleLock(lock, ownerPath)) &&
        (await reclaimStaleLock(lock, ownerPath))
      ) {
        continue
      }
      if (performance.now() >= deadline) {
        throw new AtomicError("lock_timeout", { operation: "Codex session state", sideEffectsPossible: false })
      }
      await delay(25)
    }
  }
  const path = join(root, "session.json")
  const contextPath = join(root, "context.md")
  try {
    return await run({
      contextPath,
      async read() {
        try {
          return stateSchema.parse(JSON.parse(await readFile(path, "utf8")))
        } catch (error) {
          if (errorCode(error, "ENOENT")) return undefined
          throw error
        }
      },
      save: (state) => writePrivate(path, JSON.stringify(state)),
      clearContext: () => rm(contextPath, { force: true }),
    })
  } finally {
    if ((await readLockOwner(ownerPath)) === owner) await rm(lock, RM_LOCK_OPTIONS)
  }
}
