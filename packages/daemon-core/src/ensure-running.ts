import type { DaemonEndpointPaths } from "./endpoint-paths.ts"
const DEFAULT_READY_TIMEOUT_MS = 5_000
const DEFAULT_POLL_INTERVAL_MS = 100
const FAILED_SPAWN_COOLDOWN_MS = 5_000
const failedSpawnUntil = new Map<string, number>()

export class DaemonUnreachableError extends Error {
  constructor(socketPath: string) {
    super(`Daemon did not become reachable at ${socketPath}`)
    this.name = "DaemonUnreachableError"
  }
}

export interface EnsureDaemonDeps {
  probe(paths: DaemonEndpointPaths, signal?: AbortSignal): Promise<boolean>
  spawnDaemon(paths: DaemonEndpointPaths): void
  sleep(ms: number, signal?: AbortSignal): Promise<void>
  now(): number
}

export interface EnsureDaemonOptions {
  readyTimeoutMs?: number
  pollIntervalMs?: number
  readonly signal?: AbortSignal
}

export async function ensureDaemonRunning(
  paths: DaemonEndpointPaths,
  deps: EnsureDaemonDeps,
  options: EnsureDaemonOptions = {},
): Promise<void> {
  const readyTimeoutMs = options.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS
  const signal = options.signal

  throwIfAborted(signal)
  if (await awaitWithSignal(deps.probe(paths, signal), signal)) {
    failedSpawnUntil.delete(paths.socket)
    return
  }
  throwIfAborted(signal)
  const retryAt = failedSpawnUntil.get(paths.socket)
  if (retryAt !== undefined && deps.now() < retryAt) throw new DaemonUnreachableError(paths.socket)
  failedSpawnUntil.delete(paths.socket)
  deps.spawnDaemon(paths)
  try {
    await waitUntilReachable(paths, deps, readyTimeoutMs, pollIntervalMs, signal)
  } catch (error) {
    if (!signal?.aborted) failedSpawnUntil.set(paths.socket, deps.now() + FAILED_SPAWN_COOLDOWN_MS)
    throw error
  }
}

async function waitUntilReachable(
  paths: DaemonEndpointPaths,
  deps: EnsureDaemonDeps,
  readyTimeoutMs: number,
  pollIntervalMs: number,
  signal: AbortSignal | undefined,
): Promise<void> {
  const deadline = deps.now() + readyTimeoutMs
  for (;;) {
    throwIfAborted(signal)
    if (await awaitWithSignal(deps.probe(paths, signal), signal)) return
    if (deps.now() >= deadline) throw new DaemonUnreachableError(paths.socket)
    await awaitWithSignal(deps.sleep(pollIntervalMs, signal), signal)
  }
}

function awaitWithSignal<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return promise
  if (signal.aborted) return Promise.reject(abortError(signal))
  return new Promise<T>((resolve, reject) => {
    let settled = false
    const finish = (run: () => void): void => {
      if (settled) return
      settled = true
      signal.removeEventListener("abort", onAbort)
      run()
    }
    const onAbort = (): void => finish(() => reject(abortError(signal)))
    signal.addEventListener("abort", onAbort, { once: true })
    promise.then(
      (value) => finish(() => resolve(value)),
      (error: unknown) => finish(() => reject(error)),
    )
  })
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw abortError(signal)
}

function abortError(signal: AbortSignal): Error {
  const reason = signal.reason
  if (reason instanceof Error) return reason
  const error = new Error(typeof reason === "string" ? reason : "daemon startup cancelled")
  error.name = "AbortError"
  return error
}
