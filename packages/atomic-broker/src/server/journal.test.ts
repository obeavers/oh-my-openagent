import { test, expect, afterEach } from "bun:test"
import { appendFileSync, mkdtempSync, rmSync, readFileSync, writeFileSync, readdirSync, existsSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { openJournal } from "./journal"
import { readJournal } from "./journal-replay"
import { compactJournal } from "./journal-compaction"
import { ingestInbox } from "./inbox"
import { spoolRecording } from "../client/recording-spool"
const roots: string[] = []
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true })
})
const path = () => {
  const dir = mkdtempSync(join(tmpdir(), "wal-"))
  roots.push(dir)
  return join(dir, "journal.ndjson")
}
const owner = { nonce: "test", pid: process.pid, startedAt: "now" }
const session = {
  agent: "opencode",
  owner: "omo",
  sessionId: "id",
  cwd: "/repo",
  checkout: "/repo",
  repository: "/repo",
  timeoutMs: 1000,
  generation: 1,
} as const
const entry = {
  session,
  event: { agent: "opencode", verb: "session-start", payload: { session_id: "id" } },
  admission: "queued",
  eventId: "event",
} as const
test("given a synchronizing batch when two writes arrive then both receipts await the next durable group", async () => {
  const file = path(),
    received = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>()
  const groups: string[][] = []
  const j = await openJournal(
    file,
    owner,
    () => {},
    async (_, data) => {
      const kinds = data
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l).kind)
      groups.push(kinds)
      if (kinds.includes("queued")) {
        received.resolve()
        await release.promise
      }
    },
  )
  const queued = j.transitions.queued(entry)
  await received.promise
  expect(j.counts().queued).toBe(0)
  const one = j.append({ kind: "in_flight", id: "event", attempt: 1 }),
    two = j.append({ kind: "requeued", id: "event", reason: "known_not_started" })
  release.resolve()
  await Promise.all([queued, one, two])
  expect(groups.at(-1)).toEqual(["in_flight", "requeued"])
  expect(j.counts().queued).toBe(1)
})
test("given a full journal when admission is attempted then no work is visible and the writer fails closed", async () => {
  const j = await openJournal(
    path(),
    owner,
    () => {},
    async (_, data) => {
      if (data.includes('"kind":"queued"')) throw Object.assign(new Error("disk full"), { code: "ENOSPC" })
    },
  )
  await expect(j.transitions.queued(entry)).rejects.toMatchObject({ code: "broker_unavailable" })
  expect(j.status()).toBe("journal_unavailable")
  expect(j.counts().queued).toBe(0)
  await expect(j.transitions.queued(entry)).rejects.toMatchObject({ code: "broker_unavailable" })
})
test("given a torn tail when replaying then durable lines survive and new appends remain readable", async () => {
  const file = path(),
    j = await openJournal(file, owner, () => {})
  await j.transitions.queued(entry)
  appendFileSync(file, '{"kind":')
  const recovered = await openJournal(file, owner, () => {})
  await recovered.transitions.inFlight(entry.eventId)
  expect((await readJournal(file)).live.get(entry.eventId)?.state).toBe("in_flight")
  expect(recovered.status()).toBe("ok")
})
test("given a corrupt completed line when recovering then later restarts refuse writes too", async () => {
  const file = path()
  writeFileSync(file, "{}\n")
  const j = await openJournal(file, owner, () => {})
  expect(j.status()).toBe("journal_corrupt")
  expect((await openJournal(file, owner, () => {})).status()).toBe("journal_corrupt")
  await expect(j.transitions.queued(entry)).rejects.toMatchObject({ code: "broker_unavailable" })
})
test("given a replaced owner before compact rename then the previous journal remains intact", async () => {
  const file = path(),
    j = await openJournal(file, owner, () => {})
  await j.transitions.queued(entry)
  await j.transitions.inFlight(entry.eventId)
  await j.transitions.uncertain(entry.eventId, "command_failed")
  const before = readFileSync(file)
  let fence = 0
  await expect(
    compactJournal(file, j.state, { ...owner, kind: "header", v: 1, at: 0, protocol: 1 }, () => {
      if (++fence === 2) throw new Error("lost owner")
    }),
  ).rejects.toThrow("lost owner")
  expect(readFileSync(file)).toEqual(before)
  await j.compact()
  const recovered = await readJournal(file)
  expect(recovered.live.get(entry.eventId)).toMatchObject({ manual: true, state: "in_flight" })
  expect([...recovered.lanes.values()][0]?.accepted.get(entry.eventId)).toBe("queued")
})
test("given an ended and acknowledged lane when compacting then its prompt data is removed", async () => {
  const file = path(),
    j = await openJournal(file, owner, () => {})
  for (const [id, verb] of [
    ["a", "session-start"],
    ["b", "session-end"],
  ] as const) {
    await j.transitions.queued({ ...entry, eventId: id, event: { ...entry.event, verb } })
    await j.transitions.inFlight(id)
    await j.transitions.acknowledged(id)
  }
  await j.compact()
  expect(existsSync(file)).toBe(false)
})
test("given two unordered spool files when ingesting then sequence is preserved and files remain until durable", async () => {
  const inbox = join(path(), "..", "inbox")
  spoolRecording(inbox, [{ ...entry, seq: 2, eventId: "second" }])
  spoolRecording(inbox, [{ ...entry, seq: 1, eventId: "first" }])
  const ids: string[] = []
  await ingestInbox(inbox, async (e) => {
    ids.push(e.eventId)
    expect(readdirSync(inbox)).toHaveLength(2)
  })
  expect(ids).toEqual(["first", "second"])
  expect(readdirSync(inbox)).toEqual([])
})
test("given an out-of-order spawned callback after acknowledged when recorded then journal stays replayable and valid", async () => {
  // given
  const file = path()
  const j = await openJournal(
    file,
    owner,
    () => {},
    undefined,
    async () => "12345",
  )
  await j.transitions.queued({ ...entry, eventId: "race-1" })
  await j.transitions.inFlight("race-1")
  await j.transitions.acknowledged("race-1")
  // when
  j.transitions.spawned("race-1", process.pid)
  await j.compact()
  const reopened = await openJournal(file, owner, () => {})
  // then
  expect(reopened.status()).toBe("ok")
  expect(reopened.state.live.size).toBe(0)
})
test("given an invalid transition when appended then the write rejects without corrupting the journal on disk", async () => {
  // given
  const file = path()
  const j = await openJournal(file, owner, () => {})
  await j.transitions.queued({ ...entry, eventId: "valid-1" })
  // when
  await expect(j.append({ kind: "acknowledged", id: "missing-event", via: "dispatch" })).rejects.toMatchObject({
    code: "invalid_input",
  })
  // then
  const reopened = await openJournal(file, owner, () => {})
  expect(reopened.status()).toBe("ok")
  expect(reopened.state.live.has("valid-1")).toBe(true)
})
test("given completed merges with updated lead when compacting then terminal merge entries and retired lanes are pruned", async () => {
  // given
  const file = path()
  const j = await openJournal(file, owner, () => {})
  await j.transitions.queued({ ...entry, eventId: "done-1" })
  await j.transitions.inFlight("done-1")
  await j.transitions.acknowledged("done-1")
  await j.append({
    kind: "session",
    session,
    started: true,
    retired: true,
    correlation: "complete",
    seen: ["done-1"],
    ackedVerbs: ["session-start"],
    accepted: [["done-1", "queued"]],
  })
  await j.append({
    kind: "merge",
    item: {
      runId: "run-1",
      intent: "intent-1",
      owner: "omo",
      logicalChild: "child-1",
      attempt: 0,
      workspace: "ws-1",
      generation: "gen-1",
      hashes: ["h1"],
      files: ["a.ts"],
      phase: "integrated",
    },
  })
  await j.append({ kind: "lead_update", update: { runId: "run-1", phase: "updated" } })
  // when
  await j.compact()
  // then
  expect(j.state.merges.size).toBe(0)
  expect(j.state.lanes.size).toBe(0)
  expect(j.state.leadUpdates.get("run-1")?.phase).toBe("updated")
  const reopened = await openJournal(file, owner, () => {})
  expect(reopened.status()).toBe("ok")
  expect(reopened.state.merges.size).toBe(0)
})
test("given a corrupt journal file quarantined during recovery when clean compaction runs then readJournal clears corrupt and preserves forensics under quarantine", async () => {
  // given
  const file = path()
  const dir = join(file, "..")
  const corruptPayload = "{}\n"
  writeFileSync(file, corruptPayload)
  const repaired = await readJournal(file, true)
  expect(repaired.corrupt).toBe(true)
  const corruptNames = readdirSync(dir).filter((name) => /^journal\.corrupt-/.test(name))
  expect(corruptNames).toHaveLength(1)
  const corruptName = corruptNames[0]
  if (corruptName === undefined) throw new Error("expected a quarantined corrupt journal file")
  expect((await readJournal(file)).corrupt).toBe(true)

  // when
  await compactJournal(file, repaired, { ...owner, kind: "header", v: 1, at: Date.now(), protocol: 1 }, () => {})

  // then
  expect(repaired.corrupt).toBe(false)
  expect((await readJournal(file)).corrupt).toBe(false)
  expect(readdirSync(dir).filter((name) => /^journal\.corrupt-/.test(name))).toEqual([])
  const quarantineFile = join(dir, "quarantine", corruptName)
  expect(existsSync(quarantineFile)).toBe(true)
  expect(readFileSync(quarantineFile, "utf8")).toBe(corruptPayload)
  const reopened = await openJournal(file, owner, () => {})
  expect(reopened.status()).toBe("ok")
})
