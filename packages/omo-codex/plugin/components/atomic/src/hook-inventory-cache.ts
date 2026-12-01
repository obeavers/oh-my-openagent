import { mkdir, readFile, stat } from "node:fs/promises"
import { homedir } from "node:os"
import { isAbsolute, join } from "node:path"
import * as z from "zod"
import { codexAtomicStateRoot, digest, errorCode, writePrivate } from "./runtime-state"

const DEFAULT_HOOK_INVENTORY_TTL_MS = 5 * 60 * 1000

const cacheEntrySchema = z.strictObject({
  repository: z.string(),
  bundle: z.string(),
  checkedAt: z.number(),
  bundleMtimeMs: z.number().nullable(),
  configMtimeMs: z.number().nullable(),
})

function codexHomePath(): string {
  const override = process.env["CODEX_HOME"]
  return override && isAbsolute(override) ? override : join(homedir(), ".codex")
}

async function mtimeOrNull(path: string): Promise<number | null> {
  try {
    return (await stat(path)).mtimeMs
  } catch (error) {
    if (errorCode(error, "ENOENT") || errorCode(error, "ENOTDIR")) return null
    throw error
  }
}

export async function verifyCachedHookInventory(input: {
  readonly repository: string
  readonly bundle: string
  readonly verify: () => Promise<void>
  readonly stateRoot?: string
  readonly codexHome?: string
  readonly ttlMs?: number
  readonly now?: () => number
}): Promise<{ readonly cached: boolean }> {
  const now = input.now ?? (() => Date.now())
  const ttlMs = input.ttlMs ?? DEFAULT_HOOK_INVENTORY_TTL_MS
  const stateRoot = input.stateRoot ?? codexAtomicStateRoot()
  const codexHome = input.codexHome ?? codexHomePath()
  const cacheDir = join(stateRoot, "hook-inventory-cache")
  const cachePath = join(cacheDir, `${digest(JSON.stringify([input.repository, input.bundle, codexHome]))}.json`)

  const [bundleMtimeMs, configMtimeMs] = await Promise.all([
    mtimeOrNull(input.bundle),
    mtimeOrNull(join(codexHome, "config.toml")),
  ])

  const existing = await readFile(cachePath, "utf8").catch((error: unknown) => {
    if (errorCode(error, "ENOENT")) return undefined
    throw error
  })
  if (existing !== undefined) {
    try {
      const parsed = cacheEntrySchema.safeParse(JSON.parse(existing))
      if (
        parsed.success &&
        parsed.data.repository === input.repository &&
        parsed.data.bundle === input.bundle &&
        parsed.data.bundleMtimeMs === bundleMtimeMs &&
        parsed.data.configMtimeMs === configMtimeMs &&
        now() - parsed.data.checkedAt < ttlMs
      ) {
        return { cached: true }
      }
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error
    }
  }

  await input.verify()
  await mkdir(cacheDir, { recursive: true, mode: 0o700 })
  await writePrivate(
    cachePath,
    JSON.stringify({
      repository: input.repository,
      bundle: input.bundle,
      checkedAt: now(),
      bundleMtimeMs,
      configMtimeMs,
    }),
  )
  return { cached: false }
}
