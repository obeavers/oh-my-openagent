import { createHash, randomUUID } from "node:crypto"
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import { atomicRecordingJournalPath, openAtomicRecordingJournal } from "@oh-my-opencode/atomic-core"
import { log } from "../../shared/logger"

function stateRoot() {
  return join(process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "oh-my-openagent", "atomic")
}

export function opLedgerDirectory() {
  return join(stateRoot(), "ops")
}

function assignmentName(repository: string, sessionId: string) {
  return `${createHash("sha256")
    .update(JSON.stringify([repository, sessionId]))
    .digest("hex")}.json`
}

export async function readIntentAssignment(repository: string, sessionId: string): Promise<string | undefined> {
  try {
    const input: unknown = JSON.parse(
      await readFile(join(stateRoot(), "intent", assignmentName(repository, sessionId)), "utf8"),
    )
    return typeof input === "string" && input.length > 0 ? input : undefined
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined
    log("[atomic] intent assignment unavailable", { sessionId })
    return undefined
  }
}

async function writeState(directory: string, name: string, value: unknown): Promise<void> {
  const root = join(stateRoot(), directory)
  await mkdir(root, { recursive: true, mode: 0o700 })
  const temp = join(root, `${randomUUID()}.tmp`)
  await writeFile(temp, JSON.stringify(value), { flag: "wx", mode: 0o600 })
  try {
    await rename(temp, join(root, name))
  } finally {
    await rm(temp, { force: true })
  }
}

export function saveIntentAssignment(repository: string, sessionId: string, intentId: string) {
  return writeState("intent", assignmentName(repository, sessionId), intentId)
}

export async function resolveAtomicRecording(
  agent: "opencode" | "pi",
  repository: string,
  id: number,
): Promise<boolean> {
  const journal = await openAtomicRecordingJournal(atomicRecordingJournalPath(agent), null)
  try {
    return (
      journal.entries(repository).some((entry) => entry.id === id && entry.session.agent === agent) &&
      (await journal.resolve(id))
    )
  } finally {
    journal.close()
  }
}
