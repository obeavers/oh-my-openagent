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
export async function listenBroker(input: {
  socket: string
  token: string
  ping: () => unknown
  retire: () => void
  route: (r: BrokerRequest, s: AbortSignal) => Promise<unknown>
}) {
  const sockets = new Set<Socket>()
  let requests = 0,
    lastActive = Date.now()
  const server = createServer((socket) => {
    sockets.add(socket)
    lastActive = Date.now()
    const running = new Map<string | number, AbortController>()
    const send = (v: unknown) => {
      if (!socket.destroyed) socket.write(encodeJsonLine(v))
    }
    socket.on("error", () => socket.destroy())
    socket.once("close", () => {
      sockets.delete(socket)
      lastActive = Date.now()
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
        abort = new AbortController()
        running.set(id, abort)
        requests++
        const result =
          r.method === "omo/ping"
            ? input.ping()
            : r.method === "omo/retire"
              ? { retiring: true }
              : await input.route(r, abort.signal)
        send({ jsonrpc: "2.0", id, result })
        if (r.method === "omo/retire") setImmediate(input.retire)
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
