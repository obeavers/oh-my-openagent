import { randomUUID } from "node:crypto"
import { openSync, fsyncSync, writeFileSync, closeSync, renameSync } from "node:fs"
import { join } from "node:path"
import { ensurePrivateDirectory } from "@oh-my-opencode/daemon-core"
import type { SpoolEvent } from "../server/inbox"
export function spoolRecording(inbox: string, events: readonly SpoolEvent[]) {
  if (!events.length) return
  ensurePrivateDirectory(inbox)
  const name = join(inbox, randomUUID()),
    fd = openSync(name + ".tmp", "wx", 0o600)
  try {
    writeFileSync(fd, events.map((e) => JSON.stringify(e) + "\n").join(""))
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  renameSync(name + ".tmp", name + ".ndjson")
  const directory = openSync(inbox, "r")
  try {
    fsyncSync(directory)
  } finally {
    closeSync(directory)
  }
}
