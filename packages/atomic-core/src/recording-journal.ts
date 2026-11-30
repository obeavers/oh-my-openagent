import { mkdir, open, readdir, readFile, stat } from "node:fs/promises"
import { dirname, join } from "node:path"
import { homedir } from "node:os"
import * as z from "zod"
import { processOwnerProbe } from "@oh-my-opencode/isolation-core/process-identity"
import type { AtomicAgentOperations } from "./client-agent"
import { ATOMIC_HOOK_VERBS } from "./contracts"
import { AtomicError } from "./errors"
import type { AtomicPendingRecording, AtomicRecordingJournal } from "./recording"
import { openAtomicDatabase } from "./sqlite"

const Event = z
  .discriminatedUnion("agent", [
    z.object({ agent: z.literal("pi"), verb: z.enum(ATOMIC_HOOK_VERBS.pi) }),
    z.object({ agent: z.literal("opencode"), verb: z.enum(ATOMIC_HOOK_VERBS.opencode) }),
    z.object({ agent: z.literal("codex"), verb: z.enum(ATOMIC_HOOK_VERBS.codex) }),
  ])
  .and(
    z.object({
      payload: z.record(z.string(), z.unknown()),
      turnId: z.string().optional(),
      toolCallId: z.string().optional(),
      settleUntracked: z.array(z.string()).optional(),
    }),
  )

const Pending = z
  .object({
    session: z.object({
      agent: z.enum(["pi", "opencode", "codex"]),
      generation: z.number().int(),
      sessionId: z.string().min(1),
      cwd: z.string().min(1),
      checkout: z.string().min(1),
      repository: z.string().min(1),
      timeoutMs: z.number().int().positive(),
      owner: z.literal("omo"),
    }),
    event: Event,
    state: z.enum(["queued", "in_flight"]),
  })
  .refine(({ session, event }) => session.agent === event.agent && session.sessionId === event.payload.session_id)

const Row = z.object({
  id: z.number().int().positive(),
  state: Pending.shape.state,
  data: z.string(),
  owner: z.number().nullable(),
})

function decode(row: unknown) {
  const { id, state, data, owner } = Row.parse(row)
  const pending: AtomicPendingRecording = Pending.parse({
    ...z.record(z.string(), z.unknown()).parse(JSON.parse(data)),
    state,
  })
  return { id, ...pending, dispatchingHere: owner === process.pid }
}

export function atomicRecordingJournalPath(
  agent: "opencode" | "pi",
  environment: Readonly<Record<string, string | undefined>> = process.env,
) {
  const home = environment.HOME ?? environment.USERPROFILE ?? homedir()
  const root = join(environment.XDG_STATE_HOME || join(home, ".local", "state"), "oh-my-openagent", "atomic")
  return join(root, "recording", agent === "opencode" ? "opencode.sqlite" : "senpi.sqlite")
}

function absent(error: unknown) {
  return error instanceof Error && "code" in error && error.code === "ENOENT"
}

function finalizeStatement(statement: unknown) {
  if (statement && typeof statement === "object" && "finalize" in statement) {
    const finalize = Reflect.get(statement, "finalize")
    if (typeof finalize === "function") finalize.call(statement)
  }
}

export async function openAtomicRecordingJournal(path: string, legacy: string | null = dirname(path)) {
  await mkdir(dirname(path), { mode: 0o700, recursive: true })
  try {
    const privateFile = await open(path, "wx", 0o600)
    await privateFile.close()
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error
  }
  const db = await openAtomicDatabase(path)
  const statements: unknown[] = []
  const prepare = (sql: string) => {
    const statement = db.prepare(sql)
    statements.push(statement)
    return statement
  }
  const closeAll = () => {
    for (const statement of statements.splice(0)) finalizeStatement(statement)
    db.close()
  }
  try {
    db.exec(`
      PRAGMA busy_timeout = 100;
      PRAGMA secure_delete = ON;
      CREATE TABLE IF NOT EXISTS pending (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        repository TEXT NOT NULL, session TEXT NOT NULL,
        state TEXT NOT NULL, data TEXT NOT NULL, owner INTEGER
      );
      CREATE INDEX IF NOT EXISTS lane ON pending (repository, session, id);
      CREATE TABLE IF NOT EXISTS imported (path TEXT PRIMARY KEY);
    `)
    const add = prepare("INSERT INTO pending(repository, session, state, data) VALUES (?, ?, ?, ?)")
    const append = (entry: AtomicPendingRecording) =>
      Number(
        add.run(entry.session.repository, entry.session.sessionId, entry.state, JSON.stringify(entry)).lastInsertRowid,
      )
    const seen = prepare("SELECT path FROM imported WHERE path = ?")
    const remember = prepare("INSERT INTO imported VALUES (?)")
    const files =
      legacy === null
        ? []
        : (
            await readdir(legacy, { withFileTypes: true }).catch((error: unknown) => {
              if (absent(error)) return []
              throw error
            })
          ).filter((file) => file.isFile() && /^[0-9a-f-]{36}\.json$/.test(file.name))
    const batches = await Promise.all(
      files.map(async ({ name }) => {
        const file = join(legacy ?? dirname(path), name)
        return { file, order: (await stat(file)).mtimeMs }
      }),
    )
    for (const { file } of batches.sort((a, b) => a.order - b.order || a.file.localeCompare(b.file))) {
      if (seen.get(file)) continue
      const entries = z.array(Pending).parse(JSON.parse(await readFile(file, "utf8")))
      db.exec("BEGIN IMMEDIATE")
      try {
        if (!seen.get(file)) {
          for (const entry of entries) append(entry)
          remember.run(file)
        }
        db.exec("COMMIT")
      } catch (error) {
        db.exec("ROLLBACK")
        throw error
      }
    }
    const list = prepare("SELECT id, state, data, owner FROM pending WHERE repository = ? ORDER BY id")
    const get = prepare("SELECT id, state, data, owner FROM pending WHERE id = ?")
    const claim = prepare(`
      UPDATE pending SET state = 'in_flight', owner = ? WHERE id = ? AND state = 'queued'
      AND id = (SELECT MIN(head.id) FROM pending head WHERE head.repository = pending.repository AND head.session = pending.session)
    `)
    const done = prepare("DELETE FROM pending WHERE id = ? AND state = 'in_flight'")
    const requeue = prepare("UPDATE pending SET state = 'queued', owner = NULL WHERE id = ? AND owner = ?")
    const release = prepare("UPDATE pending SET owner = NULL WHERE id = ? AND owner = ?")
    const owner = prepare("SELECT owner FROM pending WHERE id = ? AND state = 'in_flight'")
    const discard = prepare("DELETE FROM pending WHERE id = ? AND state = 'in_flight' AND owner IS ?")
    const journal = {
      append,
      entries: (repository: string) => list.all(repository).map(decode),
      claim(id: number) {
        if (claim.run(process.pid, id).changes === 1) return "claimed"
        return get.get(id) == null ? "acknowledged" : "blocked"
      },
      state(id: number) {
        return Row.nullish().parse(get.get(id))?.state
      },
      requeue(id: number) {
        requeue.run(id, process.pid)
      },
      acknowledge(id: number) {
        done.run(id)
      },
      release(id: number) {
        release.run(id, process.pid)
      },
      async resolve(id: number) {
        const row = z.object({ owner: z.number().nullable() }).nullish().parse(owner.get(id))
        if (row == null || (row.owner !== null && (await processOwnerProbe.pidAlive(row.owner, null)) !== "dead"))
          return false
        return discard.run(id, row.owner).changes === 1
      },
      close() {
        closeAll()
      },
    } satisfies AtomicRecordingJournal & { resolve(id: number): Promise<boolean>; close(): void }
    return journal
  } catch (error) {
    closeAll()
    throw new AtomicError("operation_indeterminate", {
      operation: "recording journal",
      sideEffectsPossible: false,
      diagnostic: String(error),
    })
  }
}

export async function inspectAtomicRecordingJournal(path: string, repository: string) {
  const info = await stat(path).catch((error: unknown) => {
    if (absent(error)) return undefined
    throw error
  })
  if (info === undefined) return []
  const db = await openAtomicDatabase(path, true)
  const statement = db.prepare("SELECT id, state, data, owner FROM pending WHERE repository = ? ORDER BY id")
  try {
    return statement.all(repository).map(decode)
  } finally {
    finalizeStatement(statement)
    db.close()
  }
}

export async function discardAtomicRecording(
  client: Pick<AtomicAgentOperations, "recordingSession">,
  request: { readonly repository: string; readonly key: string; readonly signal?: AbortSignal },
) {
  const { key, repository, signal } = request
  const agent = key.startsWith("pi:") ? "pi" : "opencode"
  const id = Number(key.slice(agent.length + 1))
  const path = atomicRecordingJournalPath(agent)
  const matches = (entry: AtomicPendingRecording & { readonly id: number }) =>
    entry.id === id && entry.state === "in_flight" && entry.session.agent === agent
  const entry = (await inspectAtomicRecordingJournal(path, repository)).find(matches)
  const refusal = () =>
    new AtomicError("ownership_mismatch", {
      operation: "discard recording",
      sideEffectsPossible: false,
      message: "No matching inactive in-flight recording entry with a verified Atomic session in this repository.",
    })
  if (entry === undefined) throw refusal()
  const { cwd, sessionId } = entry.session
  if ((await client.recordingSession({ cwd, sessionId, signal })) !== sessionId) throw refusal()
  const journal = await openAtomicRecordingJournal(path, null)
  try {
    if (signal?.aborted)
      throw new AtomicError("cancelled", { operation: "discard recording", sideEffectsPossible: false })
    if (
      !journal
        .entries(repository)
        .some((item) => matches(item) && item.session.sessionId === sessionId && item.session.cwd === cwd) ||
      !(await journal.resolve(id))
    )
      throw refusal()
    return { discarded: key }
  } finally {
    journal.close()
  }
}
