import { randomUUID } from "node:crypto"
import { AtomicError, type AtomicRecordingPort } from "@oh-my-opencode/atomic-core"
import { Admission, Receipt, RecordParams } from "../protocol/wire-schema"
import { unavailable } from "../protocol/wire-error"
import { ConnectionLost, type BrokerConnection } from "./broker-connection"
import { spoolRecording } from "./recording-spool"
import type { SpoolEvent } from "../server/inbox"
import * as z from "zod"
const APPEND_ACK_MS = 250
export function createBrokerRecordingPort(connection: BrokerConnection, inbox: string): AtomicRecordingPort {
  let seq = 0,
    closing = false
  const pending = new Map<string, SpoolEvent>(),
    tails = new Map<string, Promise<unknown>>()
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
  return {
    record(session, event, eventId = randomUUID().toString()) {
      if (closing) return Promise.reject(unavailable("record closed"))
      const item = { ...RecordParams.parse({ session, event, eventId }), seq: ++seq }
      pending.set(eventId, item)
      const prior = tails.get(session.sessionId) ?? Promise.resolve()
      const task = prior
        .catch(() => {})
        .then(async () => {
          let result: z.infer<typeof Admission> = "ignored"
          for (const p of pending.values()) {
            if (p.session.sessionId !== item.session.sessionId) continue
            try {
              result = await send(p)
              pending.delete(p.eventId)
            } catch (e) {
              if (e instanceof AtomicError && e.code === "invalid_input") pending.delete(p.eventId)
              throw e
            }
            if (p.eventId === eventId) break
          }
          return result
        })
      tails.set(session.sessionId, task)
      return task
    },
    async settleParent(scope) {
      await tails.get(scope.sessionId)
      return z.boolean().parse(await connection.request("atomic/record.settle", scope, { mutation: true }))
    },
    async flush(key, budget) {
      await tails.get(key.sessionId)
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
