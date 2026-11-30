import { AtomicError, workspaceCommands, type AtomicClient } from "@oh-my-opencode/atomic-core"
import type { Journal } from "./journal"
import { awaitOrphan, recoveryEvidence } from "./recovery-evidence"
import { laneKey, type Live } from "./journal-replay"
export const PARK_RECHECK_MS = [5000, 30000, 120000, 600000] as const
export async function reconcile(
  work: Live,
  deps: {
    client: AtomicClient
    journal: Journal
    acquire: () => Promise<() => void>
    diagnostic: (work: Live) => void
  },
  final = false,
) {
  const { client, journal } = deps,
    { session, event, id } = work
  const ack = () => journal.append({ kind: "acknowledged", id, via: "reconciled" })
  const park = () =>
    journal.append(
      final
        ? { kind: "abandoned", id, reason: "recheck_exhausted" }
        : { kind: "parked", id, error: "operation_indeterminate", manual: false },
    )
  journal.fence()
  if (work.manual || work.state === "queued") return
  if (!(await awaitOrphan(work))) return park()
  const evidence = recoveryEvidence(client, work)
  const landed = async () =>
    (await evidence.health()) ||
    (event.verb === "stop" &&
      (session.lifecycleRunId ? (await evidence.lifecycle()).row?.state === "completed" : await evidence.ledger()))
  if (await landed()) return ack()
  const release = await deps.acquire()
  try {
    const max = event.verb === "stop" ? 2 : 1
    for (let replay = Math.max(0, work.attempt - 1); replay < max; replay++) {
      journal.fence()
      if (event.verb === "stop" && session.lifecycleRunId) {
        const { row, owned, ttl } = await evidence.lifecycle()
        if (row?.state === "completed") return ack()
        if (!owned || row?.state !== "running" || !row.resumable || !ttl || ttl < 0) {
          if (await evidence.ledger()) return ack()
          return park()
        }
        await client[workspaceCommands].lifecycleResume({
          cwd: session.cwd,
          run: session.lifecycleRunId,
          ttlSeconds: ttl,
        })
      }
      await journal.transitions.inFlight(id)
      try {
        await client.dispatchHook({
          ...event,
          cwd: session.cwd,
          timeoutMs: session.timeoutMs,
          onSpawn: (pid) => journal.transitions.spawned(id, pid),
        })
        await journal.waitSpawned(id)
        if (event.verb !== "stop" || (await landed())) {
          await ack()
          if (event.verb === "stop" && !(await evidence.verified())) deps.diagnostic(work)
          return
        }
      } catch (e) {
        if (!(e instanceof AtomicError)) throw e
        await journal.waitSpawned(id)
      }
    }
    if (event.verb === "stop" && session.lifecycleRunId && (await evidence.lifecycle()).owned) {
      try {
        await client[workspaceCommands].lifecycleAbandon({ cwd: session.cwd, run: session.lifecycleRunId })
      } catch (e) {
        if (!(e instanceof AtomicError)) throw e
        await park()
        return
      }
      for (const item of [...journal.state.live.values()])
        if (
          laneKey(item.session) === laneKey(session) &&
          (item.id === id || (event.turnId && item.event.turnId === event.turnId))
        )
          await journal.append({ kind: "abandoned", id: item.id, reason: "replay_exhausted" })
      return
    }
    await park()
  } finally {
    release()
  }
}
