import { createServer, type Socket } from "node:net"
import { once } from "node:events"
import { AtomicError } from "@oh-my-opencode/atomic-core"
import { authenticateMessage, createLineDecoder, encodeJsonLine } from "@oh-my-opencode/daemon-core"
import {
  ATOMIC_BROKER_PROTOCOL_VERSION as VERSION,
  MAX_FRAME_BYTES,
  Request,
  type BrokerRequest,
} from "../protocol/wire-schema"
import { encodeError, unavailable } from "../protocol/wire-error"
const DEFAULT_MAX_CONNECTIONS = 64
const DEFAULT_MAX_IN_FLIGHT_REQUESTS = 128
const DEFAULT_IDLE_SOCKET_TIMEOUT_MS = 5 * 60 * 1000

export async function listenBroker(input: {
  socket: string
  token: string
  ping: () => unknown
  retire: () => void
  route: (r: BrokerRequest, s: AbortSignal) => Promise<unknown>
  maxConnections?: number
  maxInFlightRequests?: number
  idleSocketTimeoutMs?: number
}) {
  const maxConnections = input.maxConnections ?? DEFAULT_MAX_CONNECTIONS
  const maxInFlightRequests = input.maxInFlightRequests ?? DEFAULT_MAX_IN_FLIGHT_REQUESTS
  const idleSocketTimeoutMs = input.idleSocketTimeoutMs ?? DEFAULT_IDLE_SOCKET_TIMEOUT_MS
  const sockets = new Set<Socket>()
  let requests = 0,
    lastActive = Date.now()
  const server = createServer((socket) => {
    if (sockets.size >= maxConnections) {
      socket.destroy()
      return
    }
    sockets.add(socket)
    lastActive = Date.now()
    const running = new Map<string | number, AbortController>()
    const writeQueue: { readonly line: string; readonly onFlushed?: () => void }[] = []
    let pausedForWrite = false,
      writeScheduled = false,
      writing = false,
      flushTimer: ReturnType<typeof setTimeout> | undefined
    // Bun 1.4.4 on Windows named pipes stalls if a write() is chained inside a
    // write callback (oven-sh/bun#49310), so defer queued flushes to a timer turn.
    const scheduleFlush = () => {
      if (writing || writeScheduled || writeQueue.length === 0 || socket.destroyed) return
      writeScheduled = true
      if (process.platform === "win32") {
        flushTimer = setTimeout(() => {
          flushTimer = undefined
          flushWrites()
        }, 0)
        flushTimer.unref?.()
      } else {
        queueMicrotask(flushWrites)
      }
    }
    const flushWrites = () => {
      writeScheduled = false
      if (writing || writeQueue.length === 0) return
      if (socket.destroyed || !socket.writable) {
        for (const item of writeQueue.splice(0)) item.onFlushed?.()
        return
      }
      const batch = writeQueue.splice(0)
      const payload = batch.length === 1 && batch[0] ? batch[0].line : batch.map((item) => item.line).join("")
      writing = true
      const flushed = socket.write(payload, () => {
        writing = false
        for (const item of batch) item.onFlushed?.()
        scheduleFlush()
      })
      if (
        !flushed &&
        socket.writableNeedDrain &&
        socket.writableLength >= socket.writableHighWaterMark &&
        !pausedForWrite
      ) {
        pausedForWrite = true
        socket.pause()
        socket.once("drain", () => {
          pausedForWrite = false
          if (!socket.destroyed) socket.resume()
        })
      }
    }
    const send = (v: unknown, onFlushed?: () => void) => {
      if (socket.destroyed || !socket.writable) {
        onFlushed?.()
        return
      }
      writeQueue.push({ line: encodeJsonLine(v), onFlushed })
      scheduleFlush()
    }
    if (idleSocketTimeoutMs > 0) {
      socket.setTimeout(idleSocketTimeoutMs)
      socket.on("timeout", () => {
        if (running.size === 0) socket.destroy()
      })
    }
    socket.on("error", () => socket.destroy())
    socket.once("close", () => {
      sockets.delete(socket)
      lastActive = Date.now()
      if (flushTimer !== undefined) {
        clearTimeout(flushTimer)
        flushTimer = undefined
      }
      writeScheduled = false
      for (const item of writeQueue.splice(0)) item.onFlushed?.()
      for (const abort of running.values()) abort.abort()
    })
    async function handle(raw: unknown) {
      const auth = authenticateMessage(raw, input.token, VERSION)
      if ("error" in auth) {
        send(auth)
        return
      }
      const { id } = auth
      let abort: AbortController | undefined
      try {
        const parsed = Request.safeParse(auth.input)
        if (!parsed.success)
          throw new AtomicError("invalid_input", { operation: "broker request", sideEffectsPossible: false })
        const r = parsed.data
        if (r.method === "$/cancelRequest") {
          running.get(r.params.id)?.abort()
          return
        }
        if (id === null || running.has(id))
          throw new AtomicError("invalid_input", { operation: "request id", sideEffectsPossible: false })
        const control = r.method === "omo/ping" || r.method === "omo/retire"
        if (!control && requests >= maxInFlightRequests) {
          throw unavailable("broker overloaded", false, `in-flight limit (${maxInFlightRequests}) reached`)
        }
        abort = new AbortController()
        running.set(id, abort)
        requests++
        const result =
          r.method === "omo/ping"
            ? input.ping()
            : r.method === "omo/retire"
              ? { retiring: true }
              : await input.route(r, abort.signal)
        if (r.method === "omo/retire") {
          send({ jsonrpc: "2.0", id, result }, () => setImmediate(input.retire))
        } else {
          send({ jsonrpc: "2.0", id, result })
        }
      } catch (e) {
        const error =
          e instanceof AtomicError
            ? e
            : abort?.signal.aborted
              ? new AtomicError("cancelled", { operation: auth.method ?? "request", sideEffectsPossible: true })
              : unavailable(auth.method ?? "request", true, String(e))
        send({
          jsonrpc: "2.0",
          id,
          error: { code: -32010, message: error.message, data: { atomic: encodeError(error) } },
        })
      } finally {
        if (abort && id !== null) {
          running.delete(id)
          requests--
          lastActive = Date.now()
        }
      }
    }
    const decoder = createLineDecoder(
      (raw) => {
        void handle(raw)
      },
      () => socket.destroy(),
      { maxBufferBytes: MAX_FRAME_BYTES, onOverflow: () => socket.destroy() },
    )
    socket.on("data", (b) => decoder.push(b))
  })
  const bound = once(server, "listening")
  server.listen(input.socket)
  await bound
  return {
    activity: () => ({ connections: sockets.size, requests, lastActive }),
    async close() {
      const closed = once(server, "close")
      server.close()
      for (const socket of sockets) socket.destroy()
      await closed
    },
  }
}
