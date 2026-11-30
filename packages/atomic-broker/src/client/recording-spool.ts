import { randomUUID } from "node:crypto"
import { openSync, fsyncSync, writeFileSync, closeSync, renameSync } from "node:fs"
import { join } from "node:path"
import { ensurePrivateDirectory, unlinkQuietly } from "@oh-my-opencode/daemon-core"
import type { SpoolEvent } from "../server/inbox"
export function spoolRecording(inbox: string, events: readonly SpoolEvent[]) {
  if (!events.length) return
  ensurePrivateDirectory(inbox)
  const name = join(inbox, randomUUID()),
    temp = name + ".tmp",
    fd = openSync(temp, "wx", 0o600)
  let renamed = false
  try {
    try {
      writeFileSync(fd, events.map((e) => JSON.stringify(e) + "\n").join(""))
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    renameSync(temp, name + ".ndjson")
    renamed = true
  } finally {
    if (!renamed) unlinkQuietly(temp)
  }
  if (process.platform !== "win32") {
    const directory = openSync(inbox, "r")
    try {
      fsyncSync(directory)
    } finally {
      closeSync(directory)
    }
  }
}
