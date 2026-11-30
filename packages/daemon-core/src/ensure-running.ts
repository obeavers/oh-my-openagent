import type { DaemonEndpointPaths } from "./endpoint-paths.ts"
const DEFAULT_READY_TIMEOUT_MS = 5_000
const DEFAULT_POLL_INTERVAL_MS = 100
const FAILED_SPAWN_COOLDOWN_MS = 5_000
const MAX_COOLDOWN_ENTRIES = 1024
const failedSpawnUntil = new Map<string, number>()
const inFlightEnsures = new Map<string, Promise<void>>()

export class DaemonUnreachableError extends Error {
  constructor(socketPath: string) {
    super(`Daemon did not become reachable at ${socketPath}`)
    this.name = "DaemonUnreachableError"
  }
}

export interface EnsureDaemonDeps {
  probe(paths: DaemonEndpointPaths, signal?: AbortSignal, remainingMs?: number): Promise<boolean>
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
  const signal = options.signal
  for (;;) {
    throwIfAborted(signal)
    const active = inFlightEnsures.get(paths.socket)
    if (active) {
      try {
        await awaitWithSignal(active, signal)
        return
      } catch (error) {
        if (signal?.aborted || !isAbortError(error)) throw error
        continue
      }
    }
    const run = runEnsureDaemon(paths, deps, options)
    inFlightEnsures.set(paths.socket, run)
    const cleanup = (): void => {
      if (inFlightEnsures.get(paths.socket) === run) inFlightEnsures.delete(paths.socket)
    }
    run.then(cleanup, cleanup)
    return await run
  }
}

async function runEnsureDaemon(
  paths: DaemonEndpointPaths,
  deps: EnsureDaemonDeps,
  options: EnsureDaemonOptions,
): Promise<void> {
  const readyTimeoutMs = options.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS
  const signal = options.signal

  throwIfAborted(signal)
  pruneExpiredCooldowns(deps.now())
  if (await awaitWithSignal(deps.probe(paths, signal, readyTimeoutMs), signal)) {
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
    if (!signal?.aborted) {
      const now = deps.now()
      pruneExpiredCooldowns(now)
      failedSpawnUntil.set(paths.socket, now + FAILED_SPAWN_COOLDOWN_MS)
      if (failedSpawnUntil.size > MAX_COOLDOWN_ENTRIES) {
        const oldest = failedSpawnUntil.keys().next().value
        if (oldest !== undefined) failedSpawnUntil.delete(oldest)
      }
    }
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
    const remainingBeforeProbe = Math.max(0, deadline - deps.now())
    if (await awaitWithSignal(deps.probe(paths, signal, remainingBeforeProbe), signal)) return
    const remaining = deadline - deps.now()
    if (remaining <= 0) throw new DaemonUnreachableError(paths.socket)
    await awaitWithSignal(deps.sleep(Math.min(pollIntervalMs, remaining), signal), signal)
  }
}

function pruneExpiredCooldowns(now: number): void {
  for (const [socketPath, retryAt] of failedSpawnUntil) {
    if (now >= retryAt) failedSpawnUntil.delete(socketPath)
  }
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError"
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
