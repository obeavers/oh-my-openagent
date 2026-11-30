import { Socket } from "node:net"
import { authEnvelope, readAuthToken } from "./auth-envelope.ts"
import type { OwnerPing } from "./ownership.ts"
import type { DaemonEndpointPaths } from "./endpoint-paths.ts"
import { createLineDecoder, encodeJsonLine } from "./json-line.ts"
const PROBE_TIMEOUT_MS = 2000
export async function probeDaemon(
  paths: DaemonEndpointPaths,
  protocolVersion: number,
  timeoutMs: number = PROBE_TIMEOUT_MS,
  signal?: AbortSignal,
): Promise<boolean> {
  const token = readAuthToken(paths)
  if (!token) return false
  return (await pingDaemon(paths, protocolVersion, token, timeoutMs, signal)) !== null
}

export function pingDaemon(
  paths: DaemonEndpointPaths,
  protocolVersion: number,
  token: string,
  timeoutMs: number = PROBE_TIMEOUT_MS,
  signal?: AbortSignal,
): Promise<OwnerPing | null> {
  return new Promise((resolve) => {
    const socket = new Socket()
    let settled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const finish = (value: OwnerPing | null): void => {
      if (settled) return
      settled = true
      if (timer !== undefined) clearTimeout(timer)
      signal?.removeEventListener("abort", onAbort)
      socket.destroy()
      resolve(value)
    }
    const onAbort = (): void => finish(null)
    const decoder = createLineDecoder(
      (message) => {
        finish(parsePingResponse(message))
      },
      () => finish(null),
      { maxBufferBytes: 8192, onOverflow: () => finish(null) },
    )
    socket.once("connect", () => {
      socket.write(
        encodeJsonLine({
          jsonrpc: "2.0",
          id: 1,
          method: "omo/ping",
          params: { _omo: authEnvelope(token, protocolVersion) },
        }),
      )
    })
    socket.on("data", (chunk) => decoder.push(chunk))
    socket.once("end", () => {
      finish(null)
    })
    socket.once("close", () => {
      finish(null)
    })
    socket.once("error", () => {
      finish(null)
    })
    timer = setTimeout(() => finish(null), timeoutMs)
    timer.unref?.()
    if (signal?.aborted) {
      onAbort()
      return
    }
    signal?.addEventListener("abort", onAbort, { once: true })
    socket.connect(paths.socket)
  })
}

function parsePingResponse(message: unknown): OwnerPing | null {
  if (!message || typeof message !== "object" || Array.isArray(message)) return null
  const result = Reflect.get(message, "result")
  if (!result || typeof result !== "object" || Array.isArray(result)) return null
  const pid = Reflect.get(result, "pid")
  const nonce = Reflect.get(result, "nonce")
  const startedAt = Reflect.get(result, "startedAt")
  const endpoint = Reflect.get(result, "endpoint")
  if (typeof pid !== "number" || typeof nonce !== "string" || typeof startedAt !== "string") return null
  if (!endpoint || typeof endpoint !== "object" || Array.isArray(endpoint)) return null
  const path = Reflect.get(endpoint, "path")
  const kind = Reflect.get(endpoint, "kind")
  if (typeof path !== "string") return null
  if (kind === "windows") return { pid, nonce, startedAt, endpoint: { kind, path } }
  if (kind === "missing") return { pid, nonce, startedAt, endpoint: { kind, path } }
  const dev = Reflect.get(endpoint, "dev")
  const ino = Reflect.get(endpoint, "ino")
  if (kind === "unix" && typeof dev === "number" && typeof ino === "number") {
    return { pid, nonce, startedAt, endpoint: { kind, path, dev, ino } }
  }
  return null
}
