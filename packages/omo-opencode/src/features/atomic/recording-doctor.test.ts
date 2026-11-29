import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  atomicRecordingJournalPath,
  openAtomicRecordingJournal,
  type AtomicPendingRecording,
} from "@oh-my-opencode/atomic-core"
import { atomicRecordingDetails } from "../../cli/doctor/checks/atomic-recording"
import { resolveAtomicRecording } from "./session-state"

test("doctor counts pending states for the requested repository and follows discard resolution", async () => {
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

    // when
    const before = await atomicRecordingDetails(cwd)
    const discarded = await resolveAtomicRecording("opencode", cwd, id)
    const after = await atomicRecordingDetails(cwd)

    // then
    expect(before.unresolved).toBe(2)
    expect(before.details.join("\n")).toContain(`queued=1, in_flight=1; ${file}`)
    expect(before.details.join("\n")).toContain(`--discard-atomic-recording opencode:${id}`)
    expect(discarded).toBe(true)
    expect(after.unresolved).toBe(1)
    expect(after.details.join("\n")).toContain(`queued=1, in_flight=0; ${file}`)
  } finally {
    if (previous === undefined) delete process.env.XDG_STATE_HOME
    else process.env.XDG_STATE_HOME = previous
    await rm(cwd, { recursive: true, force: true })
  }
})
