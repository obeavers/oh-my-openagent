import { randomUUID } from "node:crypto"
import { AtomicError } from "./errors"
import type { RecordingKey, Lane } from "./recording"
import type {
  DurableRecordingEntry,
  RecordingTransitions,
  RecordingSnapshot,
  AtomicRecordingReceipt,
} from "./recording-port"
import {
  admitRecordingEvent,
  type AtomicRecordingSession,
  type AtomicRecordingEvent,
  type AtomicRecordingAdmission,
} from "./recording-session"
const DEFAULT_MAX_RETAINED_ADMISSIONS = 2048

export function durableAdmission(access: {
  lane: (s: RecordingKey) => Lane | undefined
  open: (s: AtomicRecordingSession) => boolean
  start: (lane: Lane) => void
  closing: () => boolean
  transitions?: RecordingTransitions
  maxRetainedAdmissions?: number
}) {
  const { open, start } = access
  const maxRetainedAdmissions = access.maxRetainedAdmissions ?? DEFAULT_MAX_RETAINED_ADMISSIONS
  const admissions = new Map<string, Promise<AtomicRecordingAdmission>>()
  const settledAdmissions = new Set<string>()
  const tails = new Map<string, Promise<unknown>>()
  function record(
    session: AtomicRecordingSession,
    event: AtomicRecordingEvent,
    eventId = randomUUID().toString(),
  ): Promise<AtomicRecordingAdmission> {
    const prior = admissions.get(eventId)
    if (prior) return prior
    const key = JSON.stringify([session.repository, session.sessionId]),
      previous = tails.get(key)
    const next = (previous ?? Promise.resolve()).then(async () => {
      if (access.closing()) return "ignored" as const
      open(session)
      const lane = access.lane(session)
      if (!lane || lane.current.session.generation !== session.generation) return "ignored" as const
      const current = { ...lane.current, seen: new Set(lane.current.seen) }
      const admission = admitRecordingEvent(current, event)
      if (admission === "degraded" || (admission === "incomplete" && current.correlation === "complete"))
        current.correlation = admission
      if (admission === "queued" || admission === "incomplete") {
        await access.transitions?.queued({ eventId, session, event, admission })
        if (event.verb === "user-prompt") lane.prompt = event
        lane.queue.push({ eventId, session, event })
      }
      lane.current = current
      start(lane)
      return admission
    })
    admissions.set(eventId, next)
    const tail = next.then(
      () => {
        settledAdmissions.add(eventId)
        if (settledAdmissions.size > maxRetainedAdmissions) {
          for (const oldId of settledAdmissions) {
            settledAdmissions.delete(oldId)
            admissions.delete(oldId)
            if (settledAdmissions.size <= maxRetainedAdmissions) break
          }
        }
      },
      () => {
        admissions.delete(eventId)
        settledAdmissions.delete(eventId)
      },
    )
    tails.set(key, tail)
    void tail.then(() => {
      if (tails.get(key) === tail) tails.delete(key)
    })
    return next
  }
  function restoreDurable(snapshot: RecordingSnapshot, entries: readonly DurableRecordingEntry[], blocked: boolean) {
    open(snapshot.session)
    const lane = access.lane(snapshot.session)
    if (!lane) return
    lane.current = { ...snapshot, seen: new Set(snapshot.seen) }
    lane.ackedVerbs = new Set(snapshot.ackedVerbs)
    lane.lastStoppedTurnId = snapshot.lastStoppedTurnId
    lane.queue.splice(0, lane.queue.length, ...entries)
    delete lane.inFlight
    delete lane.failure
    if (blocked && entries.length) {
      lane.inFlight = entries[0]
      lane.failure = {
        error: new AtomicError("operation_indeterminate", { operation: "recording", sideEffectsPossible: true }),
      }
    }
    start(lane)
  }
  function receipt(session: RecordingKey): AtomicRecordingReceipt {
    const lane = access.lane(session)
    const current = lane?.current.session.generation === session.generation ? lane.current : undefined
    return {
      pending: lane?.queue.length ?? 0,
      blocked: lane?.failure !== undefined,
      started: current?.started ?? false,
      ended: current?.retired ?? false,
      turnOpen: current?.turnId !== undefined,
      correlation: current?.correlation ?? "complete",
      ackedVerbs: [...(lane?.ackedVerbs ?? [])],
      lastStoppedTurnId: lane?.lastStoppedTurnId,
      failure:
        lane?.failure?.error instanceof AtomicError
          ? lane.failure.error.code
          : lane?.failure
            ? "operation_indeterminate"
            : undefined,
    }
  }
  async function flushReceipt(session: RecordingKey, timeoutMs: number, signal?: AbortSignal) {
    const key = JSON.stringify([session.repository, session.sessionId])
    let timer: ReturnType<typeof setTimeout> | undefined
    let finish: (() => void) | undefined
    let expired = false
    try {
      await Promise.race([
        (async () => {
          await tails.get(key)
          if (!expired && !signal?.aborted && !access.closing() && timeoutMs > 0) {
            const lane = access.lane(session)
            if (lane !== undefined && lane.current.session.generation === session.generation && lane.queue.length > 0) {
              start(lane)
            }
          }
          await access.lane(session)?.worker
        })(),
        new Promise<void>((resolve) => {
          finish = () => {
            expired = true
            resolve()
          }
          timer = setTimeout(finish, Math.max(0, timeoutMs))
          if (signal?.aborted) finish()
          else signal?.addEventListener("abort", finish, { once: true })
        }),
      ])
    } finally {
      clearTimeout(timer)
      if (finish) signal?.removeEventListener("abort", finish)
    }
    return receipt(session)
  }
  return { record, restoreDurable, flushReceipt, receipt, accepted: () => Promise.all(tails.values()) }
}
