import { mkdir, readFile, readdir, rename, stat, unlink } from "node:fs/promises"
import { basename, join } from "node:path"
import { AtomicError } from "@oh-my-opencode/atomic-core"
import * as z from "zod"
import { RecordParams } from "../protocol/wire-schema"
import { absent } from "./journal-replay"
const MAX_QUARANTINE_FILES = 128
const Spooled = RecordParams.and(z.object({ seq: z.number().int().nonnegative() }))
export type SpoolEvent = z.infer<typeof Spooled>
async function pruneQuarantine(dir: string) {
  const entries = await readdir(dir, { withFileTypes: true }).catch((e: unknown) => {
    if (absent(e)) return []
    throw e
  })
  const files = entries.filter((e) => e.isFile()).map((e) => join(dir, e.name))
  if (files.length <= MAX_QUARANTINE_FILES) return
  const withTime = await Promise.all(
    files.map(async (file) => ({
      file,
      mtimeMs: await stat(file).then(
        (info) => info.mtimeMs,
        () => 0,
      ),
    })),
  )
  withTime.sort((a, b) => a.mtimeMs - b.mtimeMs || a.file.localeCompare(b.file))
  const excess = withTime.slice(0, withTime.length - MAX_QUARANTINE_FILES)
  for (const item of excess) {
    await unlink(item.file).catch((e: unknown) => {
      if (!absent(e)) throw e
    })
  }
}
async function quarantineFile(inboxPath: string, file: string, reason: unknown) {
  const dir = join(inboxPath, "quarantine")
  await mkdir(dir, { recursive: true, mode: 0o700 })
  await rename(file, join(dir, basename(file))).catch((error: unknown) => {
    if (!absent(error)) throw error
  })
  await pruneQuarantine(dir)
  process.emitWarning(
    `Quarantined broker inbox file ${basename(file)}: ${reason instanceof Error ? reason.message : String(reason)}`,
  )
}
function isStaleInboxError(error: unknown) {
  return absent(error) || (error instanceof AtomicError && error.code === "ownership_mismatch")
}
export async function ingestInbox(path: string, admit: (event: SpoolEvent) => Promise<void>) {
  const entries = await readdir(path, { withFileTypes: true }).catch((e: unknown) => {
    if (absent(e)) return []
    throw e
  })
  const files = entries.filter((e) => e.isFile() && e.name.endsWith(".ndjson")).map((e) => join(path, e.name))
  const items: { file: string; event: SpoolEvent }[] = []
  const quarantined = new Set<string>()
  for (const file of files) {
    try {
      const trimmed = (await readFile(file, "utf8")).trim()
      if (!trimmed) {
        quarantined.add(file)
        await quarantineFile(path, file, "empty inbox spool file")
        continue
      }
      const parsed = trimmed.split("\n").map((line) => Spooled.parse(JSON.parse(line)))
      for (const event of parsed) items.push({ file, event })
    } catch (error) {
      if (!(error instanceof SyntaxError || error instanceof z.ZodError)) throw error
      quarantined.add(file)
      await quarantineFile(path, file, error)
    }
  }
  items.sort((a, b) => a.event.session.sessionId.localeCompare(b.event.session.sessionId) || a.event.seq - b.event.seq)
  for (const item of items) {
    if (quarantined.has(item.file)) continue
    try {
      await admit(item.event)
    } catch (error) {
      if (!isStaleInboxError(error)) throw error
      quarantined.add(item.file)
      await quarantineFile(path, item.file, error)
    }
  }
  for (const f of files) {
    if (!quarantined.has(f))
      await unlink(f).catch((e: unknown) => {
        if (!absent(e)) throw e
      })
  }
}
