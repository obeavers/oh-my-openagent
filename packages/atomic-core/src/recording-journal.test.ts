import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createReplaySpawn, exited, readFixture } from "./__fixtures__/replay-spawn"
import { createAtomicClient } from "./client"
import { createAtomicRecordingCoordinator } from "./recording"
import { atomicRecordingJournalPath, openAtomicRecordingJournal } from "./recording-journal"
import type { AtomicRecordingSession } from "./recording-session"

test("restart never replays an uncertain head and replays its followers in order after resolution", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "atomic-recording-test-"))
  try {
    // given
    const path = join(cwd, "recording.sqlite")
    const session = {
      sessionId: "work",
      generation: 1,
      agent: "pi",
      cwd,
      checkout: cwd,
      repository: cwd,
      owner: "omo",
      timeoutMs: 1000,
    } satisfies AtomicRecordingSession
    const original = await openAtomicRecordingJournal(path)
    let fail = true
    const replay = createReplaySpawn(({ args }) =>
      args[1] === "status"
        ? exited(readFixture("agent-status-session-json.txt"))
        : fail
          ? exited("", 4, "uncertain")
          : exited(""),
    )
    const client = createAtomicClient({
      executable: "atomic",
      environment: {},
      version: { major: 0, minor: 22, patch: 1, text: "0.22.1" },
      spawn: replay.spawn,
    })
    const options = { client, acquireLock: async () => () => {}, warn: () => {}, invalidateContext: () => {} }
    const first = createAtomicRecordingCoordinator({ ...options, journal: original })
    first.open(session)
    const base = { payload: { session_id: session.sessionId }, agent: "pi", turnId: "turn" } as const
    first.enqueue(session, { ...base, verb: "session-start" })
    first.enqueue(session, { ...base, verb: "user-prompt" })
    first.enqueue(session, { ...base, verb: "stop" })
    await first.drain()
    original.close()
    fail = false

    // when
    const journal = await openAtomicRecordingJournal(path)
    try {
      const restart = createAtomicRecordingCoordinator({ ...options, journal })
      restart.restore(cwd, cwd)
      const pending = journal.entries(cwd)
      expect(pending.map(({ state }) => state)).toEqual(["in_flight", "queued", "queued"])
      expect(await restart.isHealthy(session)).toBe(false)
      const head = pending[0]
      if (head === undefined) throw new Error("No pending head")
      expect(await journal.resolve(head.id)).toBe(true)
      expect(await restart.isHealthy(session)).toBe(true)
      expect(await restart.drain()).toEqual([])

      // then
      expect(replay.requests.filter(({ args }) => args[1] === "hooks").map(({ args }) => args[3])).toEqual([
        "session-start",
        "user-prompt",
        "stop",
      ])
      expect(journal.entries(cwd)).toEqual([])
    } finally {
      journal.close()
    }
  } finally {
    await rm(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

test("atomicRecordingJournalPath derives state path from supplied environment rather than global process.env", () => {
  expect(atomicRecordingJournalPath("opencode", { HOME: "/tmp/custom-home" })).toBe(
    join("/tmp/custom-home", ".local", "state", "oh-my-openagent", "atomic", "recording", "opencode.sqlite"),
  )
  expect(atomicRecordingJournalPath("pi", { HOME: "/tmp/h", XDG_STATE_HOME: "/tmp/xdg-state" })).toBe(
    join("/tmp/xdg-state", "oh-my-openagent", "atomic", "recording", "senpi.sqlite"),
  )
})
