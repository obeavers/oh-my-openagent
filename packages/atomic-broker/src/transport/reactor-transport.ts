import { stat } from "node:fs/promises"
import { join } from "node:path"
import {
  createCliTransport,
  resolveAtomicExecutable,
  type AtomicProcessBinding,
  type AtomicTransport,
} from "@oh-my-opencode/atomic-core"

const SERVICE_KEYS = ["XDG_RUNTIME_DIR", "ATOMIC_DAEMON_SOCKET", "ATOMIC_DAEMON_BIN"] as const

export type ReactorService =
  | { readonly kind: "found"; readonly environment: Readonly<Record<string, string>>; readonly detail: string }
  | { readonly kind: "unavailable"; readonly reason: string }

/** The variables that tell the Atomic CLI where its service lives. Only a reactor broker receives them. */
export function reactorEnvironment(source: Readonly<Record<string, string | undefined>>): Record<string, string> {
  const result: Record<string, string> = {}
  for (const key of SERVICE_KEYS) {
    const value = source[key]
    if (value !== undefined && value.length > 0) result[key] = value
  }
  return result
}

async function isSocket(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isSocket()
  } catch {
    return false
  }
}

/**
 * Atomic 0.22.x documents one service interface: with `ATOMIC_SERVICE=reactor` the CLI calls its handlers
 * through `atomicd` over a Unix socket and never falls back to local execution. This looks for that service
 * without starting anything: `ATOMIC_DAEMON_BIN`, else `atomicd` on the trusted PATH, else a live socket.
 */
export async function locateReactorService(input: {
  service: Readonly<Record<string, string>>
  pathValue: string | undefined
  cwd: string
  platform: NodeJS.Platform
  uid: number | undefined
}): Promise<ReactorService> {
  if (input.platform === "win32")
    return { kind: "unavailable", reason: "the Atomic service listens on a Unix socket, which Windows lacks" }
  const configured = input.service["ATOMIC_DAEMON_BIN"]
  const binary = await resolveAtomicExecutable({
    binaryPath: configured,
    pathValue: input.pathValue,
    cwd: input.cwd,
    platform: input.platform,
    name: "atomicd",
  })
  if (configured !== undefined && binary === undefined)
    return { kind: "unavailable", reason: `ATOMIC_DAEMON_BIN=${configured} is not an executable file` }
  const runtime = input.service["XDG_RUNTIME_DIR"] ?? join("/tmp", `atomic-${input.uid ?? 0}`)
  const socket = input.service["ATOMIC_DAEMON_SOCKET"] ?? join(runtime, "atomicd", "atomicd.sock")
  if (binary === undefined && !(await isSocket(socket)))
    return {
      kind: "unavailable",
      reason: `atomicd is not installed: ATOMIC_DAEMON_BIN is unset, PATH has no atomicd, and no service socket exists at ${socket}`,
    }
  const { ATOMIC_DAEMON_BIN: _configured, ...location } = input.service
  return {
    kind: "found",
    environment: {
      ...location,
      ATOMIC_SERVICE: "reactor",
      ...(binary === undefined ? {} : { ATOMIC_DAEMON_BIN: binary }),
    },
    detail: binary === undefined ? `service socket at ${socket}` : `atomicd at ${binary}`,
  }
}

/** The CLI transport with the service selector set, so every command of this broker uses one access mode. */
export function createReactorTransport(
  binding: AtomicProcessBinding,
  service: Readonly<Record<string, string>>,
): AtomicTransport {
  const cli = createCliTransport({ ...binding, environment: { ...binding.environment, ...service } })
  return { kind: "reactor", execute: (command, call) => cli.execute(command, call) }
}
