import { Socket } from "node:net"
import * as z from "zod"
import { AtomicError } from "@oh-my-opencode/atomic-core"
import {
  authEnvelope,
  readAuthToken,
  encodeJsonLine,
  createLineDecoder,
  AUTH_ERROR_CODE,
  PROTOCOL_ERROR_CODE,
  isAuthErrorResponse,
} from "@oh-my-opencode/daemon-core"
import type { BrokerPaths } from "../protocol/broker-paths"
import { createFramedWriter, type FramedWriteEntry } from "../protocol/framed-writer"
import { MAX_FRAME_BYTES, ATOMIC_BROKER_PROTOCOL_VERSION as VERSION, type BrokerRequest } from "../protocol/wire-schema"
import { decodeError, unavailable } from "../protocol/wire-error"
const Reply = z.object({
  jsonrpc: z.literal("2.0"),
  id: z.number(),
  result: z.unknown().optional(),
  error: z.object({ code: z.number(), data: z.looseObject({ atomic: z.unknown().optional() }).optional() }).optional(),
})
export class ConnectionLost extends AtomicError {
  constructor(
    operation: string,
    readonly written: boolean,
    mutation: boolean,
  ) {
    super("broker_unavailable", { operation, sideEffectsPossible: written && mutation })
  }
}
type Pending = { receive: (reply: z.infer<typeof Reply>) => void; lost: () => void }
export const DEFAULT_BROKER_REQUEST_TIMEOUT_MS = 30_000
const cancelled = (operation: string) => new AtomicError("cancelled", { operation, sideEffectsPossible: false })
function untilAborted<T>(work: Promise<T>, signal: AbortSignal | undefined, operation: string): Promise<T> {
  if (!signal) return work
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(cancelled(operation))
    signal.addEventListener("abort", abort, { once: true })
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort))
  })
}
export function createBrokerConnection(paths: BrokerPaths, ensure: () => Promise<void>) {
  let active:
    | Promise<{
        socket: Socket
        token: string
        pending: Map<number, Pending>
        enqueueWrite: (entry: FramedWriteEntry) => void
      }>
    | undefined
  let socket: Socket | undefined,
    nextId = 0,
    closed = false
  function connect() {
    if (closed) return Promise.reject(unavailable("connect"))
    if (active) return active
    const open = async () => {
      if (closed) throw unavailable("connect")
      await ensure()
      if (closed) throw unavailable("connect")
      const token = readAuthToken(paths)
      if (!token) throw unavailable("connect")
      const current = new Socket()
      socket = current
      const pending = new Map<number, Pending>()
      const writer = createFramedWriter(current)
      const enqueueWrite = (entry: FramedWriteEntry) => writer.enqueue(entry)
      const decoder = createLineDecoder(
        (raw) => {
          const reply = Reply.safeParse(raw)
          if (!reply.success) {
            current.destroy()
            return
          }
          pending.get(reply.data.id)?.receive(reply.data)
        },
        () => current.destroy(),
        { maxBufferBytes: MAX_FRAME_BYTES, onOverflow: () => current.destroy() },
      )
      current.on("data", (b) => decoder.push(b))
      current.on("end", () => current.destroy())
      current.on("error", () => current.destroy())
      current.on("close", () => {
        if (current === socket) {
          active = undefined
          socket = undefined
        }
        writer.dispose()
        for (const p of pending.values()) p.lost()
      })
      await new Promise<void>((resolve, reject) => {
        const end = () => {
          cleanup()
          reject(unavailable("connect"))
        }
        const ok = () => {
          cleanup()
          resolve()
        }
        const cleanup = () => {
          clearTimeout(timer)
          current.off("close", end)
          current.off("connect", ok)
        }
        const timer = setTimeout(() => current.destroy(), 5000)
        timer.unref?.()
        current.once("connect", ok)
        current.once("close", end)
        current.connect(paths.socket)
      })
      return { socket: current, pending, token, enqueueWrite }
    }
    const candidate = open()
    active = candidate
    void candidate.catch(() => {
      if (active === candidate) active = undefined
    })
    return candidate
  }
  return {
    async request(
      method: BrokerRequest["method"],
      params: object,
      options: { timeoutMs?: number; signal?: AbortSignal; mutation?: boolean } = {},
    ): Promise<unknown> {
      const { signal, mutation = false } = options
      if (signal?.aborted) throw cancelled(method)
      if (closed) throw new ConnectionLost(method, false, mutation)
      let connection: Awaited<ReturnType<typeof connect>>
      try {
        connection = await untilAborted(connect(), signal, method)
      } catch {
        if (signal?.aborted) throw cancelled(method)
        throw new ConnectionLost(method, false, mutation)
      }
      if (signal?.aborted) throw cancelled(method)
      const { socket: current, pending, token, enqueueWrite } = connection
      if (current.destroyed || !current.writable || current.writableEnded) {
        current.destroy()
        throw new ConnectionLost(method, false, mutation)
      }
      const id = ++nextId,
        _omo = authEnvelope(token, VERSION)
      const frame = encodeJsonLine({ jsonrpc: "2.0", method, id, params: { ...params, _omo } })
      if (Buffer.byteLength(frame) - 1 > MAX_FRAME_BYTES)
        throw new AtomicError("invalid_input", { operation: "broker frame", sideEffectsPossible: false })
      return new Promise((resolve, reject) => {
        let written = false
        const cleanup = () => {
          clearTimeout(timer)
          pending.delete(id)
          signal?.removeEventListener("abort", cancel)
        }
        const cancel = () => {
          cleanup()
          if (!current.destroyed && current.writable && !current.writableEnded)
            enqueueWrite({ frame: encodeJsonLine({ jsonrpc: "2.0", method: "$/cancelRequest", params: { id, _omo } }) })
          reject(
            new AtomicError(signal?.aborted ? "cancelled" : "timeout", {
              operation: method,
              sideEffectsPossible: written && mutation,
            }),
          )
        }
        const timer = setTimeout(cancel, options.timeoutMs ?? DEFAULT_BROKER_REQUEST_TIMEOUT_MS)
        timer.unref?.()
        signal?.addEventListener("abort", cancel, { once: true })
        pending.set(id, {
          lost() {
            cleanup()
            reject(new ConnectionLost(method, written, mutation))
          },
          receive(reply) {
            cleanup()
            if (reply.error?.code === AUTH_ERROR_CODE && isAuthErrorResponse(reply)) {
              reject(new AtomicError("unauthorized", { operation: method, sideEffectsPossible: false }))
              return
            }
            if (reply.error?.code === PROTOCOL_ERROR_CODE) {
              reject(new AtomicError("version_unsupported", { operation: method, sideEffectsPossible: false }))
              return
            }
            if (reply.error) {
              try {
                reject(reply.error.data?.atomic ? decodeError(reply.error.data.atomic) : unavailable(method, mutation))
              } catch (e) {
                reject(unavailable(method, mutation, String(e)))
              }
            } else resolve(reply.result)
          },
        })
        enqueueWrite({
          frame,
          onStart: () => {
            written = true
          },
          onDone: (err) => {
            if (!err) return
            const code = err instanceof Error && "code" in err ? Reflect.get(err, "code") : undefined
            if (
              code === "EPIPE" ||
              code === "ERR_STREAM_DESTROYED" ||
              code === "ERR_STREAM_WRITE_AFTER_END" ||
              code === "ENOENT"
            ) {
              written = false
            }
            current.destroy()
          },
        })
      })
    },
    close() {
      closed = true
      active = undefined
      socket?.destroy()
    },
  }
}
export type BrokerConnection = ReturnType<typeof createBrokerConnection>
