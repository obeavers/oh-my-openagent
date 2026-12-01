import { randomUUID } from "node:crypto"
import { AtomicError, type AtomicRecordingPort } from "@oh-my-opencode/atomic-core"
import { Admission, Receipt, RecordParams } from "../protocol/wire-schema"
import { unavailable } from "../protocol/wire-error"
import { ConnectionLost, type BrokerConnection } from "./broker-connection"
import { spoolRecording } from "./recording-spool"
import type { SpoolEvent } from "../server/inbox"
import * as z from "zod"
const APPEND_ACK_MS = 250
const MAX_PENDING_PER_SESSION = 2000
const DEFAULT_SETTLE_TIMEOUT_MS = 30_000
const RPC_TIMEOUT_MARGIN_MS = 2_000
const PERMANENT_RECORD_ERRORS = new Set<AtomicError["code"]>(["invalid_input", "ownership_mismatch", "unauthorized"])
type AdmissionValue = z.infer<typeof Admission>
function awaitBudget<T>(work: Promise<T>, budget: { timeoutMs: number; signal?: AbortSignal }): Promise<T> {
  const { signal, timeoutMs } = budget
  if (signal?.aborted) {
    return Promise.reject(new AtomicError("cancelled", { operation: "record flush", sideEffectsPossible: false }))
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false
    const finish = (run: () => void) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener("abort", onAbort)
      run()
    }
    const onAbort = () =>
      finish(() => reject(new AtomicError("cancelled", { operation: "record flush", sideEffectsPossible: false })))
    const timer = setTimeout(
      () => finish(() => reject(new AtomicError("timeout", { operation: "record flush", sideEffectsPossible: false }))),
      Math.max(0, timeoutMs),
    )
    timer.unref?.()
    signal?.addEventListener("abort", onAbort, { once: true })
    work.then(
      (value) => finish(() => resolve(value)),
      (error: unknown) => finish(() => reject(error)),
    )
  })
}
export function createBrokerRecordingPort(
  connection: BrokerConnection,
  inbox: string,
  options?: { readonly settleTimeoutMs?: number },
): AtomicRecordingPort {
  const settleTimeoutMs = (options?.settleTimeoutMs ?? DEFAULT_SETTLE_TIMEOUT_MS) + RPC_TIMEOUT_MARGIN_MS
  let seq = 0,
    closing = false
  const pending = new Map<string, SpoolEvent>(),
    tails = new Map<string, Promise<unknown>>()
  const sessionPending = (sessionId: string) => [...pending.values()].filter((p) => p.session.sessionId === sessionId)
  const send = async (p: SpoolEvent) => {
    const ask = () => connection.request("atomic/record", p, { timeoutMs: p.session.timeoutMs + 2000, mutation: true })
    let result
    try {
      result = await ask()
    } catch (e) {
      if (!(e instanceof ConnectionLost)) throw e
      result = await ask()
    }
    return z.object({ admission: Admission }).parse(result).admission
  }
  const deliver = async (sessionId: string, until: string | undefined) => {
    let result: AdmissionValue = "ignored"
    if (until === undefined) return result
    for (const p of sessionPending(sessionId)) {
      try {
        result = await send(p)
        pending.delete(p.eventId)
      } catch (e) {
        if (e instanceof AtomicError && PERMANENT_RECORD_ERRORS.has(e.code)) pending.delete(p.eventId)
        throw e
      }
      if (p.eventId === until) break
    }
    return result
  }
  const inLane = (sessionId: string, until: string | undefined) => {
    const task = (tails.get(sessionId) ?? Promise.resolve()).catch(() => {}).then(() => deliver(sessionId, until))
    tails.set(sessionId, task)
    const evict = () => {
      if (tails.get(sessionId) === task) tails.delete(sessionId)
    }
    task.then(evict, evict)
    return task
  }
  const drainLane = (sessionId: string) => inLane(sessionId, sessionPending(sessionId).at(-1)?.eventId)
  return {
    record(session, event, eventId = randomUUID().toString()) {
      if (closing) return Promise.reject(unavailable("record closed"))
      const item = { ...RecordParams.parse({ session, event, eventId }), seq: ++seq }
      if (!pending.has(eventId) && sessionPending(session.sessionId).length >= MAX_PENDING_PER_SESSION)
        return Promise.resolve("degraded")
      pending.set(eventId, item)
      return inLane(session.sessionId, eventId)
    },
    async settleParent(scope) {
      await drainLane(scope.sessionId)
      return z
        .boolean()
        .parse(await connection.request("atomic/record.settle", scope, { mutation: true, timeoutMs: settleTimeoutMs }))
    },
    async flush(key, budget) {
      const startedAt = Date.now()
      await awaitBudget(drainLane(key.sessionId), budget)
      const remainingMs = Math.max(0, budget.timeoutMs - (Date.now() - startedAt))
      return Receipt.parse(
        await connection.request(
          "atomic/record.flush",
          { ...key, timeoutMs: remainingMs },
          { signal: budget.signal, timeoutMs: remainingMs + 2000 },
        ),
      )
    },
    async close({ timeoutMs }) {
      closing = true
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        await Promise.race([
          Promise.allSettled(tails.values()),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, Math.min(timeoutMs, APPEND_ACK_MS))
          }),
        ])
      } finally {
        clearTimeout(timer)
      }
      spoolRecording(inbox, [...pending.values()])
    },
  }
}
