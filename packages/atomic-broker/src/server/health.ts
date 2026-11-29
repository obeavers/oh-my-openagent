import { AtomicError, type AtomicClient } from "@oh-my-opencode/atomic-core"
import type { Journal } from "./journal"
import type { AtomicRecorderHealth } from "../protocol/wire-schema"
export function createHealth(client: AtomicClient, repository: string, journal: Journal) {
  let cached: Promise<Awaited<ReturnType<AtomicClient["agentStatus"]>>> | undefined,
    expires = 0
  const failures = new Map<string, Map<string, AtomicError["code"]>>()
  return {
    invalidate() {
      cached = undefined
    },
    fail(session: string, verb: string, code: AtomicError["code"]) {
      cached = undefined
      const verbs = failures.get(session) ?? new Map()
      verbs.set(verb, code)
      failures.set(session, verbs)
    },
    ok(session: string, verb: string) {
      cached = undefined
      failures.get(session)?.delete(verb)
    },
    async read(sessionId?: string): Promise<AtomicRecorderHealth> {
      if (!cached || Date.now() >= expires) {
        cached = client.agentStatus({ cwd: repository })
        expires = Date.now() + 5000
      }
      const native = await cached.catch((e: unknown) => {
        if (e instanceof AtomicError) return undefined
        throw e
      })
      const active = new Set(
        [...journal.state.lanes.values()].filter((l) => !l.retired).map((l) => String(l.session.agent)),
      )
      const verbs = new Set(
        sessionId
          ? native?.hook_sessions
              ?.filter((s) => s.session_id === sessionId)
              .flatMap((s) =>
                Object.entries(s.health.verbs)
                  .filter(([, v]) => v.outcome !== "ok")
                  .map(([k]) => k),
              )
          : native?.hook_health?.filter((s) => active.has(s.name)).flatMap((s) => s.failing_verbs ?? []),
      )
      const failed = [...failures].filter(([s]) => !sessionId || s === sessionId).flatMap(([, v]) => [...v])
      const blocked = [...journal.state.live.values()].some(
        (w) => (!sessionId || sessionId === w.session.sessionId) && (w.manual || w.state === "parked"),
      )
      const retained = [...journal.state.lanes.values()]
        .filter((l) => !sessionId || l.session.sessionId === sessionId)
        .flatMap((l) => [...l.failingVerbs])
      const broker = journal.status()
      return {
        healthy: broker === "ok" && !blocked && !failed.length && !retained.length && !verbs.size && !!native,
        broker,
        lane: {
          blocked,
          failingVerbs: [...new Set([...retained, ...failed.map(([v]) => v)])],
          lastError: failed[0]?.[1],
        },
        atomic: native ? { failingVerbs: [...verbs] } : undefined,
        journal: journal.counts(),
      }
    },
  }
}
