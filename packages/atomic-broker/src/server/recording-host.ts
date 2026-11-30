import {
  admitRecordingEvent,
  atomicRecordingJournalPath,
  inspectAtomicRecordingJournal,
  AtomicError,
  ATOMIC_LANE_DRAIN_MS,
  createAtomicRecordingCoordinator,
  createAtomicRecordingGuard,
  type AtomicClient,
  type AtomicRecordingEvent,
  type AtomicRecordingSession,
  type AtomicRecordingAdmission,
  type AtomicRecordingLock,
  type RecordingSessionState,
} from "@oh-my-opencode/atomic-core"
import { unavailable } from "../protocol/wire-error"
import type { BrokerPaths } from "../protocol/broker-paths"
import { checkoutLocation } from "./checkout-location"
import { createCheckoutGate } from "./checkout-gate"
import { ingestInbox } from "./inbox"
import { createHealth } from "./health"
import type { Journal } from "./journal"
import { laneKey } from "./journal-replay"
import { reconcile, PARK_RECHECK_MS } from "./reconciler"
class BacklogFull extends Error {}
export async function createRecordingHost(
  paths: BrokerPaths,
  client: AtomicClient,
  journal: Journal,
  checkoutGate: ReturnType<typeof createCheckoutGate>,
  invalidate: (checkout: string) => void,
  environment: Readonly<Record<string, string | undefined>> = process.env,
) {
  const slot = createCheckoutGate(Infinity),
    guard = await createAtomicRecordingGuard({ ...paths, client })
  const acquireLock: AtomicRecordingLock = async (req) => {
    const done = await slot(paths.repository, req.timeoutMs, req.signal)
    try {
      const unlock = await guard.recordingLock({ ...req, timeoutMs: Math.min(5000, req.timeoutMs) })
      try {
        const session = req.session
        if (session && session.agent !== "codex") {
          const retained = await inspectAtomicRecordingJournal(
            atomicRecordingJournalPath(session.agent, environment),
            paths.repository,
          )
          if (retained.some((entry) => entry.session.sessionId === session.sessionId)) {
            throw new AtomicError("operation_indeterminate", {
              operation: "retained recording journal head",
              sideEffectsPossible: false,
            })
          }
        }
        const leave = await checkoutGate(req.checkout, req.timeoutMs, req.signal)
        return () => {
          leave()
          unlock()
          done()
        }
      } catch (e) {
        unlock()
        throw e
      }
    } catch (e) {
      done()
      throw e
    }
  }
  const health = createHealth(client, paths.repository, journal)
  const { state, transitions } = journal
  const engine = createAtomicRecordingCoordinator({
    client,
    acquireLock,
    invalidateContext: () => {},
    warn({ session, error }) {
      const work = [...state.live.values()].find((w) => laneKey(w.session) === laneKey(session))
      if (work) {
        health.fail(
          session.sessionId,
          work.event.verb,
          error instanceof AtomicError ? error.code : "operation_indeterminate",
        )
        invalidate(session.checkout)
      }
    },
    transitions: {
      ...transitions,
      async queued(entry) {
        const backlog = state.sessionBacklog.get(entry.session.sessionId) ?? { count: 0, bytes: 0 }
        const nextBytes = Buffer.byteLength(JSON.stringify(entry.event))
        if (backlog.count >= 2000 || backlog.bytes + nextBytes > 32 * 1024 * 1024) {
          journal.refuse()
          throw new BacklogFull()
        }
        await transitions.queued(entry)
      },
      async acknowledged(id) {
        const work = state.live.get(id)
        await transitions.acknowledged(id)
        if (work) {
          invalidate(work.session.checkout)
          health.ok(work.session.sessionId, work.event.verb)
        }
      },
    },
  })
  const timers = new Set<ReturnType<typeof setTimeout>>()
  const activeRecoveries = new Set<Promise<unknown>>()
  const laneRecoveryInFlight = new Map<string, Promise<unknown>>()
  let inboxIngest: Promise<void> | undefined
  let closing = false
  function hasNewerGeneration(sessionId: string, generation: number): boolean {
    for (const lane of state.lanes.values()) {
      if (lane.session.sessionId === sessionId && lane.session.generation > generation) return true
    }
    return false
  }
  function liveForLane(key: string) {
    return [...state.live.values()].filter((w) => laneKey(w.session) === key)
  }
  function trackRecovery<T>(key: string, work: () => Promise<T>): Promise<T> {
    const previous = laneRecoveryInFlight.get(key) ?? Promise.resolve()
    const run = previous.then(work, work)
    activeRecoveries.add(run)
    laneRecoveryInFlight.set(key, run)
    const done = () => {
      activeRecoveries.delete(run)
      if (laneRecoveryInFlight.get(key) === run) laneRecoveryInFlight.delete(key)
    }
    run.then(done, done)
    return run
  }
  function recover(key: string, step = 0): Promise<(() => void) | undefined> {
    return trackRecovery(key, async () => {
      const lane = state.lanes.get(key)
      if (!lane || closing) return undefined
      if (hasNewerGeneration(lane.session.sessionId, lane.session.generation)) return undefined
      let live = liveForLane(key)
      const head = live[0]
      if (step > 0 && (!head || head.manual || head.state !== "parked")) return undefined
      if (head && !head.manual && head.state !== "queued") {
        await reconcile(
          head,
          {
            client,
            journal,
            acquire: () =>
              acquireLock({
                checkout: head.session.checkout,
                recordingVerb: head.event.verb,
                session: head.session,
                signal: AbortSignal.timeout(head.session.timeoutMs),
                timeoutMs: head.session.timeoutMs,
              }),
            diagnostic: (w) => health.fail(w.session.sessionId, w.event.verb, "operation_indeterminate"),
          },
          step >= PARK_RECHECK_MS.length,
        )
        if (closing) return undefined
        live = liveForLane(key)
      }
      if (closing || hasNewerGeneration(lane.session.sessionId, lane.session.generation)) return undefined
      if (step > 0) {
        await engine.accepted()
        if (closing || hasNewerGeneration(lane.session.sessionId, lane.session.generation)) return undefined
        live = liveForLane(key)
      }
      const currentLane = state.lanes.get(key)
      if (!currentLane) return undefined
      const blocked = !!live[0] && live[0].state !== "queued"
      const restore = () => {
        if (closing || hasNewerGeneration(currentLane.session.sessionId, currentLane.session.generation)) return
        const latestLive = liveForLane(key)
        const latestBlocked = !!latestLive[0] && latestLive[0].state !== "queued"
        engine.restoreDurable(
          { ...currentLane, seen: [...currentLane.seen], ackedVerbs: [...currentLane.ackedVerbs] },
          latestLive,
          latestBlocked,
        )
      }
      if (blocked && !live[0]?.manual && step < PARK_RECHECK_MS.length) {
        const timer = setTimeout(() => {
          timers.delete(timer)
          if (closing) return
          void recover(key, step + 1)
            .then((resume) => resume?.())
            .catch(() => health.fail(currentLane.session.sessionId, "stop", "operation_indeterminate"))
        }, PARK_RECHECK_MS[step])
        timers.add(timer)
      }
      return restore
    })
  }
  async function drainInboxLive() {
    if (closing || state.corrupt || journal.status() !== "ok") return
    if (inboxIngest) return inboxIngest
    const run = ingestInbox(paths.inbox, async (p) => {
      const location = await checkoutLocation(paths, p.session.cwd)
      if (p.session.repository !== paths.repository || p.session.checkout !== location.checkout)
        throw new AtomicError("ownership_mismatch", { operation: "recording inbox", sideEffectsPossible: false })
      const key = laneKey(p.session)
      if (state.lanes.get(key)?.accepted.has(p.eventId)) return
      await engine.record({ ...p.session, cwd: location.cwd }, p.event, p.eventId)
    }).finally(() => {
      if (inboxIngest === run) inboxIngest = undefined
    })
    inboxIngest = run
    return run
  }
  async function startup() {
    if (state.corrupt) return
    await ingestInbox(paths.inbox, async (p) => {
      const location = await checkoutLocation(paths, p.session.cwd)
      if (p.session.repository !== paths.repository || p.session.checkout !== location.checkout)
        throw new AtomicError("ownership_mismatch", { operation: "recording inbox", sideEffectsPossible: false })
      const prev = state.lanes.get(laneKey(p.session))
      if (prev?.accepted.has(p.eventId)) return
      const preview: RecordingSessionState = prev
        ? { ...prev, seen: new Set(prev.seen) }
        : { session: p.session, started: false, retired: false, seen: new Set(), correlation: "complete" }
      const admission = admitRecordingEvent(preview, p.event)
      if (admission === "queued" || admission === "incomplete") await transitions.queued({ ...p, admission })
    })
    const latestKeys = new Map<string, { key: string; generation: number }>()
    for (const [key, lane] of state.lanes) {
      const existing = latestKeys.get(lane.session.sessionId)
      if (!existing || lane.session.generation > existing.generation) {
        latestKeys.set(lane.session.sessionId, { key, generation: lane.session.generation })
      }
    }
    const resumes = []
    for (const { key } of latestKeys.values()) resumes.push(await recover(key))
    for (const resume of resumes) resume?.()
  }
  const ready = startup()
  let startupFailed = false
  void ready.catch(() => {
    startupFailed = true
  })
  return {
    ready,
    slot,
    guard,
    async health(sessionId?: string) {
      const result = await health.read(sessionId)
      return startupFailed ? { ...result, healthy: false, broker: "journal_unavailable" as const } : result
    },
    rechecking: () => timers.size > 0 || activeRecoveries.size > 0,
    async record(
      session: AtomicRecordingSession,
      event: AtomicRecordingEvent,
      eventId: string,
    ): Promise<AtomicRecordingAdmission> {
      await ready
      if (closing || journal.status() !== "ok") throw unavailable("record")
      const key = laneKey(session)
      const inFlightRecovery = laneRecoveryInFlight.get(key)
      if (inFlightRecovery) await inFlightRecovery.catch(() => undefined)
      if (closing || journal.status() !== "ok") throw unavailable("record")
      const known = state.lanes.get(key)?.accepted.get(eventId)
      if (known) return known
      try {
        return await engine.record(session, event, eventId)
      } catch (e) {
        if (e instanceof BacklogFull) return "degraded"
        throw e
      }
    },
    async settleParent(key: { sessionId: string; cwd: string; untracked: string[] }) {
      await ready
      if (closing || journal.status() !== "ok") throw unavailable("parent settle")
      await drainInboxLive()
      return engine.settleParent({ ...key, repository: paths.repository })
    },
    async flush(key: { sessionId: string; generation: number; timeoutMs: number }, signal?: AbortSignal) {
      await ready
      await drainInboxLive()
      return engine.flushReceipt({ ...key, repository: paths.repository }, key.timeoutMs, signal)
    },
    async close() {
      closing = true
      for (const t of timers) clearTimeout(t)
      timers.clear()
      await Promise.allSettled([...activeRecoveries, ...(inboxIngest ? [inboxIngest] : [])])
      await engine.accepted()
      await engine.drain(ATOMIC_LANE_DRAIN_MS)
    },
  }
}
