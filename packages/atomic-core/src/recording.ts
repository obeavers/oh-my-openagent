import { randomUUID } from "node:crypto"
import type {
  DurableRecordingEntry,
  RecordingTransitions,
  RecordingSnapshot,
  AtomicRecordingReceipt,
} from "./recording-port"
import { setTimeout as delay } from "node:timers/promises"

import type { AtomicClient } from "./client"
import type { InvalidateAtomicContext } from "./context"
import { atomicSessionHooksHealthy, type AtomicHookAgent } from "./contracts/agent"
import { AtomicError } from "./errors"
import {
  admitRecordingEvent,
  type AtomicRecordingAdmission,
  type AtomicRecordingEvent,
  type AtomicRecordingSession,
  type RecordingSessionState,
} from "./recording-session"

const MAX_RETRY_DELAY_MS = 100
const DRAIN_TIMEOUT_MS = 5000

/** Exclusive for the checkout, including other sessions. Reject with lock_timeout if not acquired in time. */
export type AtomicRecordingLock = (request: {
  readonly checkout: string
  readonly timeoutMs: number
  readonly signal: AbortSignal
}) => Promise<() => void>

export type AtomicPendingRecording = {
  readonly session: AtomicRecordingSession
  readonly event: AtomicRecordingEvent
  /** An in-flight hook may already have changed the graph. Do not replay it blindly. */
  readonly state: "queued" | "in_flight"
}

export type RecordingOptions = {
  readonly client: Pick<AtomicClient, "dispatchHook"> & Partial<Pick<AtomicClient, "agentStatus">>
  readonly acquireLock: AtomicRecordingLock
  readonly invalidateContext: InvalidateAtomicContext
  readonly warn: (failure: { readonly session: AtomicRecordingSession; readonly error: unknown }) => void
  readonly transitions?: RecordingTransitions
  readonly journal?: AtomicRecordingJournal
}

export type AtomicRecordingJournal = {
  append(entry: AtomicPendingRecording): number
  entries(repository: string): readonly (AtomicPendingRecording & { readonly id: number })[]
  claim(id: number): "claimed" | "blocked" | "acknowledged"
  state(id: number): AtomicPendingRecording["state"] | undefined
  requeue(id: number): void
  acknowledge(id: number): void
  release(id: number): void
}

type Work = Omit<AtomicPendingRecording, "state"> & { readonly id?: number; readonly eventId?: string }
type RecordingKey = Pick<AtomicRecordingSession, "repository" | "sessionId" | "generation">
type Lane = {
  ackedVerbs: Set<string>
  lastStoppedTurnId?: string
  current: RecordingSessionState
  readonly queue: Work[]
  worker?: Promise<void>
  inFlight?: Work
  failure?: { readonly error: unknown }
}

export async function checkAtomicRecordingHealth(
  client: Pick<AtomicClient, "agentStatus">,
  scope: { readonly cwd: string; readonly sessionId: string; readonly agent: AtomicHookAgent; readonly view?: string },
) {
  try {
    const status = await client.agentStatus({ cwd: scope.cwd, signal: AbortSignal.timeout(1500) })
    return atomicSessionHooksHealthy(status, scope)
  } catch (error) {
    if (!(error instanceof AtomicError)) throw error
    return false
  }
}

export function createAtomicRecordingCoordinator(options: RecordingOptions) {
  const lanes = new Map<string, Lane>()
  const { journal } = options
  const keyOf = (key: Pick<RecordingKey, "repository" | "sessionId">) => JSON.stringify([key.repository, key.sessionId])
  const shutdown = new AbortController()
  let closing = false
  let draining: Promise<readonly AtomicPendingRecording[]> | undefined

  async function dispatch(lane: Lane, work: Work, deadline: number) {
    const { session, event } = work
    const remaining = () => Math.floor(deadline - performance.now())
    const lockTimeout = () =>
      new AtomicError("lock_timeout", { operation: "recording lock", sideEffectsPossible: false })
    const timeoutMs = remaining()
    if (timeoutMs <= 0) throw lockTimeout()
    const release = await options.acquireLock({
      checkout: session.checkout,
      timeoutMs,
      signal: shutdown.signal,
    })
    try {
      if (shutdown.signal.aborted) return false
      const dispatchBudget = remaining()
      if (dispatchBudget <= 0) throw lockTimeout()
      if (journal !== undefined && work.id !== undefined) {
        switch (journal.claim(work.id)) {
          case "acknowledged":
            return true
          case "blocked":
            throw new AtomicError("lock_timeout", { operation: "recording journal head", sideEffectsPossible: false })
          case "claimed":
            break
        }
      }
      if (work.eventId) await options.transitions?.inFlight(work.eventId)
      lane.inFlight = work
      await options.client.dispatchHook({
        agent: event.agent,
        verb: event.verb,
        payload: event.payload,
        cwd: session.cwd,
        timeoutMs: dispatchBudget,
        onSpawn: work.eventId
          ? (pid) => {
              if (work.eventId) options.transitions?.spawned(work.eventId, pid)
            }
          : undefined,
        signal: shutdown.signal,
      })
      if (work.eventId) await options.transitions?.acknowledged(work.eventId)
      if (session.generation === lane.current.session.generation) {
        lane.ackedVerbs.add(event.verb)
        if (event.verb === "stop") lane.lastStoppedTurnId = event.turnId
      }
      if (work.id !== undefined) journal?.acknowledge(work.id)
      if (event.verb === "stop") options.invalidateContext(session.repository)
      return true
    } finally {
      release()
    }
  }

  async function runLane(lane: Lane) {
    try {
      while (!shutdown.signal.aborted) {
        const work = lane.queue[0]
        if (work === undefined || lane.inFlight !== undefined) return
        if (!(await runHead(lane, work))) return
        if (shutdown.signal.aborted) return
        lane.queue.shift()
        lane.inFlight = undefined
        delete lane.failure
      }
    } finally {
      lane.worker = undefined
    }
  }

  async function runHead(lane: Lane, work: Work) {
    const deadline = performance.now() + work.session.timeoutMs
    let backoffMs = 10
    for (;;) {
      try {
        return await dispatch(lane, work, deadline)
      } catch (error) {
        const safe = error instanceof AtomicError ? !error.sideEffectsPossible : lane.inFlight === undefined
        if (lane.inFlight !== undefined && work.id !== undefined) {
          if (safe) journal?.requeue(work.id)
          else journal?.release(work.id)
        }
        if (work.eventId && lane.inFlight) {
          if (safe) await options.transitions?.requeued(work.eventId)
          else
            await options.transitions?.uncertain(
              work.eventId,
              error instanceof AtomicError ? error.code : "operation_indeterminate",
            )
        }
        if (safe) lane.inFlight = undefined
        if (shutdown.signal.aborted) return false
        const firstFailure = lane.failure === undefined
        lane.failure = { error }
        const remaining = deadline - performance.now()
        if (!safe || remaining <= 1) {
          options.warn({ session: work.session, error })
          return false
        }
        if (firstFailure && !(error instanceof AtomicError && error.code === "lock_timeout")) {
          options.warn({ session: work.session, error })
        }
        await delay(Math.min(backoffMs, remaining), undefined, { signal: shutdown.signal }).catch((abort: unknown) => {
          if (!shutdown.signal.aborted) throw abort
        })
        backoffMs = Math.min(backoffMs * 2, MAX_RETRY_DELAY_MS)
        if (shutdown.signal.aborted) return false
        if (deadline - performance.now() <= 1) {
          options.warn({ session: work.session, error })
          return false
        }
      }
    }
  }

  function start(lane: Lane) {
    if (lane.inFlight?.id !== undefined && !lane.worker && journal?.state(lane.inFlight.id) === undefined) {
      lane.queue.shift()
      delete lane.inFlight
      delete lane.failure
    }
    if (lane.failure === undefined && lane.inFlight === undefined && lane.queue.length > 0) {
      lane.worker ??= Promise.resolve().then(() => runLane(lane))
    }
  }

  function restore(repository: string, checkout: string) {
    for (const entry of journal?.entries(repository) ?? []) {
      if (entry.session.checkout !== checkout) continue
      const key = keyOf(entry.session)
      let lane = lanes.get(key)
      if (lane === undefined) {
        open({ ...entry.session, generation: -1 })
        lane = lanes.get(key)
      }
      if (lane === undefined || lane.queue.some(({ id }) => id === entry.id)) continue
      lane.queue.push(entry)
      if (entry.state === "in_flight" && lane.queue[0] === entry) {
        lane.inFlight = entry
        lane.failure = {
          error: new AtomicError("operation_indeterminate", {
            operation: "retained recording",
            sideEffectsPossible: true,
          }),
        }
        options.warn({ session: entry.session, error: lane.failure.error })
      }
    }
    for (const lane of lanes.values()) start(lane)
  }

  function open(session: AtomicRecordingSession): boolean {
    if (closing) return false
    const key = keyOf(session)
    const lane = lanes.get(key)
    if (lane !== undefined && lane.current.session.generation >= session.generation) return false
    const current: RecordingSessionState = {
      session,
      seen: new Set(),
      started: false,
      retired: false,
      correlation: "complete",
    }
    if (lane === undefined) lanes.set(key, { current, queue: [], ackedVerbs: new Set() })
    else {
      lane.current = current
      lane.ackedVerbs.clear()
      delete lane.lastStoppedTurnId
    }
    return true
  }

  function enqueue(key: RecordingKey, event: AtomicRecordingEvent): AtomicRecordingAdmission {
    const lane = lanes.get(keyOf(key))
    if (closing || lane === undefined || lane.current.session.generation !== key.generation) return "ignored"
    const admitted = admitRecordingEvent(lane.current, event)
    if (admitted === "degraded" || (admitted === "incomplete" && lane.current.correlation === "complete")) {
      lane.current.correlation = admitted
    }
    if (admitted === "queued" || admitted === "incomplete") {
      const work = { session: lane.current.session, event }
      lane.queue.push(work)
      if (journal !== undefined) {
        try {
          for (const [index, item] of lane.queue.entries()) {
            if (item.id === undefined) lane.queue[index] = { ...item, id: journal.append({ ...item, state: "queued" }) }
          }
        } catch (error) {
          lane.failure = { error }
          options.warn({ session: work.session, error })
          return admitted
        }
      }
      start(lane)
    }
    return admitted
  }

  const admissions = new Map<string, Promise<AtomicRecordingAdmission>>()
  const tails = new Map<string, Promise<unknown>>()
  function record(
    session: AtomicRecordingSession,
    event: AtomicRecordingEvent,
    eventId = randomUUID().toString(),
  ): Promise<AtomicRecordingAdmission> {
    const prior = admissions.get(eventId)
    if (prior) return prior
    const key = keyOf(session),
      previous = tails.get(key)
    const next = (previous ?? Promise.resolve()).then(async () => {
      if (closing) return "ignored" as const
      open(session)
      const lane = lanes.get(key)
      if (!lane || lane.current.session.generation !== session.generation) return "ignored" as const
      const current = { ...lane.current, seen: new Set(lane.current.seen) }
      const admission = admitRecordingEvent(current, event)
      if (admission === "degraded" || (admission === "incomplete" && current.correlation === "complete"))
        current.correlation = admission
      if (admission === "queued" || admission === "incomplete") {
        await options.transitions?.queued({ eventId, session, event, admission })
        lane.queue.push({ eventId, session, event })
      }
      lane.current = current
      start(lane)
      return admission
    })
    admissions.set(eventId, next)
    const tail = next.then(
      () => {},
      () => {
        admissions.delete(eventId)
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
    const lane = lanes.get(keyOf(snapshot.session))
    if (!lane) return
    lane.current = { ...snapshot, seen: new Set(snapshot.seen) }
    lane.ackedVerbs = new Set(snapshot.ackedVerbs)
    lane.lastStoppedTurnId = snapshot.lastStoppedTurnId
    lane.queue.push(...entries)
    if (blocked && entries.length) {
      lane.inFlight = entries[0]
      lane.failure = {
        error: new AtomicError("operation_indeterminate", { operation: "recording", sideEffectsPossible: true }),
      }
    }
    start(lane)
  }
  function receipt(session: RecordingKey): AtomicRecordingReceipt {
    const lane = lanes.get(keyOf(session))
    const current = lane?.current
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
    const key = keyOf(session)
    let timer: ReturnType<typeof setTimeout> | undefined
    let finish: (() => void) | undefined
    try {
      await Promise.race([
        (async () => {
          await tails.get(key)
          await lanes.get(key)?.worker
        })(),
        new Promise<void>((resolve) => {
          finish = resolve
          timer = setTimeout(resolve, timeoutMs)
          if (signal?.aborted) resolve()
          else signal?.addEventListener("abort", finish, { once: true })
        }),
      ])
    } finally {
      clearTimeout(timer)
      if (finish) signal?.removeEventListener("abort", finish)
    }
    return receipt(session)
  }
  /** Closes admission and hands remaining events to the adapter for durable persistence. */
  function drain(timeoutMs = DRAIN_TIMEOUT_MS): Promise<readonly AtomicPendingRecording[]> {
    closing = true
    draining ??= new Promise((resolve, reject) => {
      const pending = () =>
        [...lanes.values()].flatMap((lane) =>
          lane.queue.map((work): AtomicPendingRecording => ({
            ...work,
            state: lane.inFlight === work ? "in_flight" : "queued",
          })),
        )
      const deadline = setTimeout(
        () => {
          resolve(pending())
          shutdown.abort()
        },
        Math.min(timeoutMs, DRAIN_TIMEOUT_MS),
      )
      void Promise.all([...lanes.values()].map((lane) => lane.worker)).then(
        () => {
          clearTimeout(deadline)
          resolve(pending())
        },
        (error: unknown) => {
          clearTimeout(deadline)
          reject(error)
        },
      )
    })
    return draining
  }

  return {
    record,
    restoreDurable,
    flushReceipt,
    receipt,
    open,
    enqueue,
    restore,
    async flush(session: RecordingKey) {
      const lane = lanes.get(keyOf(session))
      if (lane === undefined || lane.current.session.generation !== session.generation) return false
      await lane.worker
      return (
        lane.current.session.generation === session.generation && lane.queue.length === 0 && lane.failure === undefined
      )
    },
    drain,
    failure: (repository: string, sessionId: string) => lanes.get(keyOf({ repository, sessionId }))?.failure,
    async isHealthy(scope: Pick<AtomicRecordingSession, "repository" | "sessionId" | "cwd" | "agent">) {
      const lane = lanes.get(keyOf(scope))
      if (lane !== undefined && !closing && lane.inFlight !== undefined && lane.failure !== undefined) start(lane)
      return (
        lane?.failure === undefined &&
        options.client.agentStatus !== undefined &&
        checkAtomicRecordingHealth({ agentStatus: options.client.agentStatus }, scope)
      )
    },
    correlation: (key: RecordingKey) => {
      const current = lanes.get(keyOf(key))?.current
      return current?.session.generation === key.generation ? current.correlation : undefined
    },
  }
}
