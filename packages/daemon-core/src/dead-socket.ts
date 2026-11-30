import { lstatSync } from "node:fs"
import { Socket } from "node:net"

import { unlinkQuietly } from "./file-lock.ts"

const LIVENESS_TIMEOUT_MS = 500

export type OrphanSocketOutcome = "absent" | "removed" | "live"

export async function removeDeadSocket(socketPath: string): Promise<OrphanSocketOutcome> {
  if (process.platform === "win32" || !isSocketFile(socketPath)) return "absent"
  if (await acceptsConnections(socketPath)) return "live"
  unlinkQuietly(socketPath)
  return "removed"
}

function isSocketFile(path: string): boolean {
  try {
    return lstatSync(path).isSocket()
  } catch (error) {
    if (error instanceof Error) return false
    throw error
  }
}

function acceptsConnections(path: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = new Socket()
    let settled = false
    const finish = (live: boolean): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.destroy()
      resolve(live)
    }
    const timer = setTimeout(() => finish(true), LIVENESS_TIMEOUT_MS)
    timer.unref?.()
    socket.once("connect", () => finish(true))
    socket.once("error", (error) => {
      const code = Reflect.get(error, "code")
      finish(code !== "ECONNREFUSED" && code !== "ENOENT")
    })
    socket.connect(path)
  })
}
