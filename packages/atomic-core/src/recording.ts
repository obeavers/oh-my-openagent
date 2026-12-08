import { durableAdmission } from "./recording-admission"
import type { RecordingTransitions } from "./recording-port"
import { setTimeout as delay } from "node:timers/promises"

import { workspaceCommands } from "./client-workspace"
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
  readonly recordingVerb?: AtomicRecordingEvent["verb"]
  readonly session?: AtomicRecordingSession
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
  readonly client: Pick<AtomicClient, "dispatchHook"> &
    Partial<Pick<AtomicClient, "agentStatus" | typeof workspaceCommands>>
  readonly acquireLock: AtomicRecordingLock
  readonly invalidateContext: InvalidateAtomicContext
  readonly warn: (failure: { readonly session: AtomicRecordingSession; readonly error: unknown }) => void
  readonly transitions?: RecordingTransitions
  readonly journal?: AtomicRecordingJournal
  /** Fires once per `stop` hook Atomic acknowledged, after the context cache was invalidated. */
  readonly onStopRecorded?: (session: AtomicRecordingSession) => void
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
export type RecordingKey = Pick<AtomicRecordingSession, "repository" | "sessionId" | "generation">
export type Lane = {
  ackedVerbs: Set<string>
  lastStoppedTurnId?: string
  current: RecordingSessionState
  readonly queue: Work[]
  prompt?: AtomicRecordingEvent
  worker?: Promise<void>
  inFlight?: Work
  failure?: { readonly error: unknown; readonly retryable?: boolean }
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

  async function dispatch(lane: Lane, work: Work, lockDeadline: number) {
    const { session, event } = work
    const remaining = () => Math.floor(lockDeadline - performance.now())
    const lockTimeout = () =>
      new AtomicError("lock_timeout", { operation: "recording lock", sideEffectsPossible: false })
    const timeoutMs = remaining()
    if (timeoutMs <= 0) throw lockTimeout()
    const release = await options.acquireLock({
      checkout: session.checkout,
      recordingVerb: event.verb,
      session,
      timeoutMs,
      signal: shutdown.signal,
    })
    try {
      if (shutdown.signal.aborted) return false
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
      if (event.verb === "stop" && event.settleUntracked?.length) {
        const commands = options.client[workspaceCommands]
        if (!commands || session.checkout !== session.repository)
          throw new AtomicError("ownership_mismatch", { operation: "stage parent files", sideEffectsPossible: false })
        await commands.stageParentFiles({
          cwd: session.repository,
          files: event.settleUntracked,
          signal: shutdown.signal,
        })
      }
      // Lock wait and hook execution have separate budgets so lock contention cannot starve a spawned hook.
      await options.client.dispatchHook({
        agent: event.agent,
        verb: event.verb,
        payload: event.payload,
        cwd: session.cwd,
        timeoutMs: session.timeoutMs,
        onSpawn: work.eventId
          ? (pid) => {
              if (work.eventId) options.transitions?.spawned(work.eventId, pid)
            }
          : undefined,
        signal: shutdown.signal,
      })
      if (work.eventId) {
        try {
          await options.transitions?.acknowledged(work.eventId)
        } catch (error) {
          throw new AtomicError("operation_indeterminate", {
            operation: "recording acknowledgement",
            sideEffectsPossible: true,
            diagnostic: String(error),
          })
        }
      }
      if (session.generation === lane.current.session.generation) {
        lane.ackedVerbs.add(event.verb)
        if (event.verb === "stop") lane.lastStoppedTurnId = event.turnId
      }
      if (work.id !== undefined) journal?.acknowledge(work.id)
      if (event.verb === "stop") {
        options.invalidateContext(session.repository)
        options.onStopRecorded?.(session)
      }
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
    const deadline = performance.now() + Math.min(work.session.timeoutMs, work.eventId ? 30000 : Infinity)
    let backoffMs = work.eventId ? 100 : 10
    for (;;) {
      try {
        return await dispatch(lane, work, deadline)
      } catch (error) {
        const safe = error instanceof AtomicError ? !error.sideEffectsPossible : lane.inFlight === undefined
        if (lane.inFlight !== undefined && work.id !== undefined) {
          if (safe) journal?.requeue(work.id)
          else journal?.release(work.id)
        }
        if (shutdown.signal.aborted && work.eventId) return false
        if (work.eventId && lane.inFlight) {
          try {
            if (safe) await options.transitions?.requeued(work.eventId)
            else
              await options.transitions?.uncertain(
                work.eventId,
                error instanceof AtomicError ? error.code : "operation_indeterminate",
              )
          } catch (transitionError) {
            lane.failure = { error: transitionError }
            options.warn({ session: work.session, error: transitionError })
            return false
          }
        }
        if (safe) lane.inFlight = undefined
        if (shutdown.signal.aborted) return false
        const firstFailure = lane.failure === undefined
        lane.failure = { error, retryable: safe }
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
        backoffMs = Math.min(backoffMs * 2, work.eventId ? 1000 : MAX_RETRY_DELAY_MS)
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
      const index = lane.queue.indexOf(lane.inFlight)
      if (index !== -1) lane.queue.splice(index, 1)
      delete lane.inFlight
      delete lane.failure
      const nextInFlight = lane.queue.find((item) => item.id !== undefined && journal?.state(item.id) === "in_flight")
      if (nextInFlight !== undefined) {
        lane.inFlight = nextInFlight
        lane.failure = {
          error: new AtomicError("operation_indeterminate", {
            operation: "retained recording",
            sideEffectsPossible: true,
          }),
        }
      }
    }
    if (lane.failure?.retryable === true && lane.inFlight === undefined && !lane.worker) delete lane.failure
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
      if (entry.state === "in_flight" && lane.inFlight === undefined) {
        const isHead = lane.queue[0] === entry
        lane.inFlight = entry
        lane.failure = {
          error: new AtomicError("operation_indeterminate", {
            operation: "retained recording",
            sideEffectsPossible: true,
            ...(isHead ? {} : { message: "Retained journal contains a non-head in-flight recording entry." }),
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
      started: session.sessionAlreadyStarted === true,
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
    const current: RecordingSessionState = { ...lane.current, seen: new Set(lane.current.seen) }
    const admitted = admitRecordingEvent(current, event)
    if (admitted === "degraded" || (admitted === "incomplete" && current.correlation === "complete")) {
      current.correlation = admitted
    }
    if (admitted === "queued" || admitted === "incomplete") {
      const work: Work = { session: current.session, event }
      let persisted: Work = work
      if (journal !== undefined) {
        try {
          for (const [index, item] of lane.queue.entries()) {
            if (item.id === undefined) lane.queue[index] = { ...item, id: journal.append({ ...item, state: "queued" }) }
          }
          persisted = { ...work, id: journal.append({ ...work, state: "queued" }) }
        } catch (error) {
          lane.failure = { error }
          options.warn({ session: work.session, error })
          return admitted
        }
      }
      lane.current = current
      if (event.verb === "user-prompt") lane.prompt = event
      lane.queue.push(persisted)
      start(lane)
    } else {
      lane.current = current
    }
    return admitted
  }

  const port = durableAdmission({
    lane: (s) => lanes.get(keyOf(s)),
    open,
    start,
    closing: () => closing,
    transitions: options.transitions,
  })
  /** Closes admission and hands remaining events to the adapter for durable persistence. */
  function drain(
    timeoutMs = DRAIN_TIMEOUT_MS,
    onWorkersSettled?: () => void,
  ): Promise<readonly AtomicPendingRecording[]> {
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
          onWorkersSettled?.()
          resolve(pending())
        },
        (error: unknown) => {
          clearTimeout(deadline)
          onWorkersSettled?.()
          reject(error)
        },
      )
    })
    return draining
  }

  return {
    ...port,
    open,
    enqueue,
    restore,
    async settleParent(key: { repository: string; sessionId: string; cwd: string; untracked?: readonly string[] }) {
      const lane = lanes.get(keyOf(key))
      const current = lane?.current.session
      const prompt = lane?.prompt
      if (
        !lane ||
        !current ||
        current.owner !== "omo" ||
        current.cwd !== key.cwd ||
        !prompt?.turnId ||
        prompt.verb !== "user-prompt" ||
        lane.current.turnId !== prompt.turnId ||
        lane.current.retired
      )
        return false
      const payload = { session_id: key.sessionId, cwd: key.cwd, timestamp: new Date().toISOString() }
      // End and reopen the same harness turn as adjacent native segments before yielding to another tool event.
      const admit = options.transitions ? port.record : enqueue
      const admissions = await Promise.all([
        admit(current, {
          agent: prompt.agent,
          verb: "stop",
          turnId: prompt.turnId,
          payload,
          settleUntracked: key.untracked ?? [],
        }),
        admit(current, { ...prompt, payload: { ...prompt.payload, ...payload } }),
      ])
      if (admissions.some((a) => a !== "queued")) return false
      await lane.worker
      return lane.queue.length === 0 && lane.failure === undefined
    },
    async flush(session: RecordingKey, flushOptions?: { readonly timeoutMs?: number; readonly signal?: AbortSignal }) {
      const lane = lanes.get(keyOf(session))
      if (lane === undefined || lane.current.session.generation !== session.generation) return false
      const timeoutMs = flushOptions?.timeoutMs
      const signal = flushOptions?.signal
      if (!closing && !signal?.aborted && (timeoutMs === undefined || timeoutMs > 0)) start(lane)
      if (timeoutMs !== undefined || signal !== undefined) {
        let timer: ReturnType<typeof setTimeout> | undefined
        let finish: (() => void) | undefined
        try {
          await Promise.race([
            lane.worker ?? Promise.resolve(),
            new Promise<void>((resolve) => {
              finish = resolve
              if (timeoutMs !== undefined) timer = setTimeout(resolve, Math.max(0, timeoutMs))
              if (signal?.aborted) resolve()
              else signal?.addEventListener("abort", finish, { once: true })
            }),
          ])
        } finally {
          clearTimeout(timer)
          if (finish) signal?.removeEventListener("abort", finish)
        }
      } else {
        await lane.worker
      }
      return (
        lane.current.session.generation === session.generation && lane.queue.length === 0 && lane.failure === undefined
      )
    },
    drain,
    failure: (repository: string, sessionId: string) => lanes.get(keyOf({ repository, sessionId }))?.failure,
    async isHealthy(scope: Pick<AtomicRecordingSession, "repository" | "sessionId" | "cwd" | "agent">) {
      const lane = lanes.get(keyOf(scope))
      if (
        lane !== undefined &&
        !closing &&
        lane.failure !== undefined &&
        (lane.inFlight !== undefined || lane.failure.retryable === true)
      )
        start(lane)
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
