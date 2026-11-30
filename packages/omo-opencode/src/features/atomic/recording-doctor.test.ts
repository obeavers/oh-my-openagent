import { expect, test } from "bun:test"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  atomicRecordingJournalPath,
  openAtomicRecordingJournal,
  type AtomicPendingRecording,
} from "@oh-my-opencode/atomic-core"
import { atomicRecordingDetails } from "../../cli/doctor/checks/atomic-recording"

test("doctor reports the repository's pending states and recovery key without writing the journal", async () => {
  // given
  const cwd = await mkdtemp(join(tmpdir(), "doctor-atomic-"))
  const previous = process.env.XDG_STATE_HOME
  process.env.XDG_STATE_HOME = cwd
  try {
    const file = atomicRecordingJournalPath("opencode")
    const journal = await openAtomicRecordingJournal(file)
    const pending = {
      session: {
        agent: "opencode",
        sessionId: "qa",
        generation: 1,
        cwd,
        checkout: cwd,
        repository: cwd,
        owner: "omo",
        timeoutMs: 1000,
      },
      event: { agent: "opencode", verb: "stop", payload: { session_id: "qa", cwd } },
      state: "in_flight",
    } satisfies AtomicPendingRecording
    const id = journal.append(pending)
    journal.append({ ...pending, state: "queued" })
    journal.append({ ...pending, session: { ...pending.session, repository: join(cwd, "other") } })
    journal.close()
    const journalBefore = await readFile(file)

    // when
    const result = await atomicRecordingDetails(cwd)

    // then
    expect(result.unresolved).toBe(2)
    expect(result.details.join("\n")).toContain(`queued=1, in_flight=1; ${file}`)
    expect(result.details.join("\n")).toContain(
      `atomic_workspace with {"operation":"discard_recording","recording_key":"opencode:${id}"}`,
    )
    expect(await readFile(file)).toEqual(journalBefore)
  } finally {
    if (previous === undefined) delete process.env.XDG_STATE_HOME
    else process.env.XDG_STATE_HOME = previous
    await rm(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})
