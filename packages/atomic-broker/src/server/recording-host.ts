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
        const pending = [...state.live.values()].filter((w) => w.session.sessionId === entry.session.sessionId)
        if (
          pending.length >= 2000 ||
          pending.reduce((sum, w) => sum + Buffer.byteLength(JSON.stringify(w.event)), 0) +
            Buffer.byteLength(JSON.stringify(entry.event)) >
            32 * 1024 * 1024
        ) {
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
  let closing = false
  async function recover(sessionId: string, step = 0) {
    const lane = [...state.lanes.values()]
      .filter((v) => v.session.sessionId === sessionId)
      .sort((a, b) => b.session.generation - a.session.generation)[0]
    if (!lane || closing) return
    let live = [...state.live.values()].filter((w) => w.session.sessionId === sessionId)
    const head = live[0]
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
      live = [...state.live.values()].filter((w) => w.session.sessionId === sessionId)
    }
    const blocked = !!live[0] && live[0].state !== "queued"
    const restore = () =>
      engine.restoreDurable({ ...lane, seen: [...lane.seen], ackedVerbs: [...lane.ackedVerbs] }, live, blocked)
    if (blocked && !live[0]?.manual && step < PARK_RECHECK_MS.length) {
      const timer = setTimeout(() => {
        timers.delete(timer)
        void recover(sessionId, step + 1)
          .then((resume) => resume?.())
          .catch(() => health.fail(lane.session.sessionId, "stop", "operation_indeterminate"))
      }, PARK_RECHECK_MS[step])
      timers.add(timer)
    }
    return restore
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
    const resumes = []
    for (const id of new Set([...state.lanes.values()].map((l) => l.session.sessionId))) resumes.push(await recover(id))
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
    rechecking: () => timers.size > 0,
    async record(
      session: AtomicRecordingSession,
      event: AtomicRecordingEvent,
      eventId: string,
    ): Promise<AtomicRecordingAdmission> {
      await ready
      if (closing || journal.status() !== "ok") throw unavailable("record")
      const key = laneKey(session),
        known = state.lanes.get(key)?.accepted.get(eventId)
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
      return engine.settleParent({ ...key, repository: paths.repository })
    },
    async flush(key: { sessionId: string; generation: number; timeoutMs: number }, signal?: AbortSignal) {
      await ready
      return engine.flushReceipt({ ...key, repository: paths.repository }, key.timeoutMs, signal)
    },
    async close() {
      closing = true
      for (const t of timers) clearTimeout(t)
      await engine.accepted()
      await engine.drain(ATOMIC_LANE_DRAIN_MS)
    },
  }
}
