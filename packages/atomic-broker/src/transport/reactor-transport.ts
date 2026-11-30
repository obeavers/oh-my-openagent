import { stat } from "node:fs/promises"
import { join, posix } from "node:path"
import {
  AtomicError,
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
  const socket =
    input.service["ATOMIC_DAEMON_SOCKET"] ??
    (input.service["XDG_RUNTIME_DIR"] !== undefined
      ? join(input.service["XDG_RUNTIME_DIR"], "atomicd", "atomicd.sock")
      : posix.join("/tmp", `atomic-${input.uid ?? 0}`, "atomicd", "atomicd.sock"))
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

const PRE_EXECUTION_REACTOR_PATTERNS = [
  /reactor service routing failed/i,
  /connection refused/i,
  /\beconnrefused\b/i,
  /failed to connect to (?:atomicd|daemon|service)/i,
]

const MID_FLIGHT_REACTOR_PATTERNS = [
  /atomicd\.sock/i,
  /no such file or directory.*atomicd/i,
  /atomicd.*no such file or directory/i,
  /atomicd.*(?:unavailable|not running|exited|died)/i,
]

type ReactorFailureKind = "pre_execution" | "mid_flight" | "none"

function classifyReactorFailure(error: unknown, detail: string): ReactorFailureKind {
  if (error instanceof AtomicError && error.code !== "command_failed" && error.code !== "spawn_failed") {
    return "none"
  }
  if (PRE_EXECUTION_REACTOR_PATTERNS.some((pattern) => pattern.test(detail))) return "pre_execution"
  if (MID_FLIGHT_REACTOR_PATTERNS.some((pattern) => pattern.test(detail))) return "mid_flight"
  return "none"
}

/**
 * Wraps an active reactor transport with a circuit breaker that demotes to the CLI transport if `atomicd`
 * becomes unreachable mid-run. Reads and unambiguous pre-execution connection failures (with no side effects)
 * fall back to the CLI immediately; mid-flight mutation disconnects demote subsequent calls without replaying
 * the potentially applied mutation.
 */
export function createReactorCircuitBreaker(input: {
  readonly reactor: AtomicTransport
  readonly cli: AtomicTransport
  readonly failureThreshold?: number
}): { readonly transport: AtomicTransport; readonly demotion: () => string | undefined } {
  const threshold = Math.max(1, input.failureThreshold ?? 1)
  let consecutiveFailures = 0
  let demotedReason: string | undefined
  const transport: AtomicTransport = {
    kind: "reactor",
    async execute(command, call) {
      if (demotedReason !== undefined) return input.cli.execute(command, call)
      try {
        const result = await input.reactor.execute(command, call)
        consecutiveFailures = 0
        return result
      } catch (error) {
        const detail =
          error instanceof AtomicError
            ? `${error.message} ${error.diagnostic ?? ""}`.trim()
            : error instanceof Error
              ? error.message
              : String(error)
        const failureKind = classifyReactorFailure(error, detail)
        if (failureKind !== "none") {
          consecutiveFailures += 1
          if (consecutiveFailures >= threshold) {
            demotedReason = `atomicd became unreachable: ${detail}`
          }
          const sideEffectsPossible = error instanceof AtomicError ? error.sideEffectsPossible : command.mutation
          const safeToRetryOnCli = !command.mutation || (failureKind === "pre_execution" && !sideEffectsPossible)
          if (safeToRetryOnCli) {
            return input.cli.execute(command, call)
          }
        }
        throw error
      }
    },
  }
  return { transport, demotion: () => demotedReason }
}
