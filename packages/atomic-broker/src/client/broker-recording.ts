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
type AdmissionValue = z.infer<typeof Admission>
export function createBrokerRecordingPort(connection: BrokerConnection, inbox: string): AtomicRecordingPort {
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
        if (e instanceof AtomicError && e.code === "invalid_input") pending.delete(p.eventId)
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
      return z.boolean().parse(await connection.request("atomic/record.settle", scope, { mutation: true }))
    },
    async flush(key, budget) {
      await drainLane(key.sessionId)
      return Receipt.parse(
        await connection.request(
          "atomic/record.flush",
          { ...key, timeoutMs: budget.timeoutMs },
          { signal: budget.signal, timeoutMs: budget.timeoutMs + 2000 },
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
