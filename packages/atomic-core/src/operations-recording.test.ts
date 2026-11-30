import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createReplaySpawn, exited } from "./__fixtures__/replay-spawn"
import { createAtomicClient } from "./client"
import { createAtomicContextService } from "./context"
import { createAtomicOperations } from "./operations"
import type { AtomicPendingRecording } from "./recording"
import { atomicRecordingJournalPath, openAtomicRecordingJournal } from "./recording-journal"

test.each(["recorded-session", "different-session"])(
  "discards only an in-flight entry whose session ledger returns its ID (ledger: %s)",
  async (ledgerSession) => {
    // given
    const directory = await mkdtemp(join(tmpdir(), "atomic-recover-"))
    const previous = process.env.XDG_STATE_HOME
    process.env.XDG_STATE_HOME = directory
    const repository = join(directory, "repo")
    const journal = await openAtomicRecordingJournal(atomicRecordingJournalPath("opencode"))
    try {
      const pending = {
        session: {
          agent: "opencode",
          sessionId: "recorded-session",
          generation: 1,
          cwd: repository,
          checkout: repository,
          repository,
          owner: "omo",
          timeoutMs: 1000,
        },
        event: { agent: "opencode", verb: "stop", payload: { session_id: "recorded-session", cwd: repository } },
        state: "in_flight",
      } satisfies AtomicPendingRecording
      const id = journal.append(pending)
      const queued = journal.append({ ...pending, state: "queued" })
      const key = `opencode:${id}`
      const observedStates: unknown[] = []
      const replay = createReplaySpawn(({ args, cwd }) => {
        if (cwd !== repository || args.join(" ") !== "session show --json -- recorded-session")
          return exited("", 1, "unexpected ledger request")
        observedStates.push(journal.state(id))
        return exited(JSON.stringify([{ session_id: ledgerSession }, []]))
      })
      const client = createAtomicClient({
        executable: "atomic",
        environment: {},
        version: { major: 0, minor: 22, patch: 1, text: "0.22.1" },
        spawn: replay.spawn,
      })
      const context = createAtomicContextService({
        client,
        policy: { enabled: false, limit: 5, budget_chars: 8000, timeout_ms: 1000, cache_ttl_ms: 10_000 },
        warn: () => {},
      })
      const operations = createAtomicOperations({ client, context, sessionId: "recovery-session" })
      const matching = ledgerSession === "recorded-session"

      // when
      const result = operations.execute({
        tool: "atomic_workspace",
        input: { operation: "discard_recording", recording_key: key },
        scope: { cwd: repository, repository, view: "dev", needsReindex: false },
      })

      // then
      if (matching) await expect(result).resolves.toEqual({ discarded: key })
      else await expect(result).rejects.toMatchObject({ code: "ownership_mismatch", sideEffectsPossible: false })
      expect(observedStates).toEqual(["in_flight"])
      expect(journal.entries(repository).map(({ id, state }) => [id, state])).toEqual(
        matching
          ? [[queued, "queued"]]
          : [
              [id, "in_flight"],
              [queued, "queued"],
            ],
      )
    } finally {
      journal.close()
      if (previous === undefined) delete process.env.XDG_STATE_HOME
      else process.env.XDG_STATE_HOME = previous
      await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    }
  },
)
