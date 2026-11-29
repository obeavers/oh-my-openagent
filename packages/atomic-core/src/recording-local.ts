import { createAtomicRecordingCoordinator, type RecordingOptions } from "./recording"
import { ATOMIC_LANE_DRAIN_MS } from "./recording-budgets"
import type { AtomicRecordingSession } from "./recording-session"
import type { AtomicRecordingPort } from "./recording-port"
export function createLocalRecordingPort(
  options: RecordingOptions & { readonly repository: string; readonly closeJournal?: () => void },
): AtomicRecordingPort & { healthy(sessionId?: string): Promise<boolean> } {
  const engine = createAtomicRecordingCoordinator(options)
  const sessions = new Map<string, AtomicRecordingSession>()
  let closed = false
  return {
    settleParent: (scope) => engine.settleParent({ ...scope, repository: options.repository }),
    record(session, event, id) {
      if (closed) return Promise.resolve("ignored")
      if (options.journal) {
        if (!sessions.has(session.sessionId)) engine.restore(session.repository, session.checkout)
        engine.open(session)
        sessions.set(session.sessionId, session)
        return Promise.resolve(engine.enqueue(session, event))
      }
      sessions.set(session.sessionId, session)
      return engine.record(session, event, id)
    },
    async healthy(sessionId) {
      const selected = [...sessions.values()].filter((s) => !sessionId || s.sessionId === sessionId)
      return (await Promise.all(selected.map((s) => engine.isHealthy(s)))).every(Boolean)
    },
    flush: (key, budget) =>
      engine.flushReceipt({ ...key, repository: options.repository }, budget.timeoutMs, budget.signal),
    async close(budget) {
      closed = true
      if (!options.journal) await engine.accepted()
      await engine.drain(Math.min(budget.timeoutMs, ATOMIC_LANE_DRAIN_MS), options.closeJournal)
    },
  }
}
