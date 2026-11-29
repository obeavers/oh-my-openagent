import { createHash, randomUUID } from "node:crypto"
import { mkdir, readFile, rename, rm, rmdir, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { isAbsolute, join, resolve } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import * as z from "zod"

import { AtomicError } from "../../../../../atomic-core/src/index"

const stateSchema = z.strictObject({
  cwd: z.string(),
  repository: z.string(),
  recording: z.enum(["disabled", "recording_owner_unknown", "omo"]),
  ended: z.boolean(),
  compacted: z.boolean().optional(),
  intent: z.string().optional(),
  seen: z.array(z.string()).max(256),
  edited: z.array(z.string()).max(8).optional(),
  cached: z.strictObject({ key: z.string(), expiresAt: z.number() }).optional(),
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
  const deadline = performance.now() + 2000
  for (;;) {
    try {
      await mkdir(lock, { mode: 0o700 })
      break
    } catch (error) {
      if (!errorCode(error, "EEXIST")) throw error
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
    await rmdir(lock)
  }
}
