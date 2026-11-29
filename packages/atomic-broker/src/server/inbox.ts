import { readFile, readdir, unlink } from "node:fs/promises"
import { join } from "node:path"
import * as z from "zod"
import { RecordParams } from "../protocol/wire-schema"
import { absent } from "./journal-replay"
const Spooled = RecordParams.and(z.object({ seq: z.number().int().nonnegative() }))
export type SpoolEvent = z.infer<typeof Spooled>
export async function ingestInbox(path: string, admit: (event: SpoolEvent) => Promise<void>) {
  const entries = await readdir(path, { withFileTypes: true }).catch((e: unknown) => {
    if (absent(e)) return []
    throw e
  })
  const files = entries.filter((e) => e.isFile() && e.name.endsWith(".ndjson")).map((e) => join(path, e.name))
  const events: SpoolEvent[] = []
  for (const file of files) {
    const contents = await readFile(file, "utf8")
    for (const line of contents.trimEnd().split("\n")) events.push(Spooled.parse(JSON.parse(line)))
  }
  events.sort((a, b) => a.session.sessionId.localeCompare(b.session.sessionId) || a.seq - b.seq)
  for (const e of events) await admit(e)
  for (const f of files) await unlink(f)
}
