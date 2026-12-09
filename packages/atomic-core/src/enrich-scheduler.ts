import type { AtomicClient } from "./client"
import { AtomicError } from "./errors"

const DEFAULT_MAX_ENRICHED = 4096
const DEFAULT_MAX_RETRIES = 3
const ABSORBED_OR_MISSING_CHANGE = /not found|unknown change|no such change|absorbed|superseded/i

export type AtomicEnrichSchedulerOptions = {
  readonly client: Pick<AtomicClient, "queryEnrichSupported" | "queryEnrich" | "sessionShow">
  readonly cwd: string
  readonly debounceMs: number
  readonly warn: (code: string) => void
  readonly setTimer?: (callback: () => void, ms: number) => unknown
  readonly clearTimer?: (handle: unknown) => void
  readonly maxEnriched?: number
  readonly maxRetries?: number
}

export type AtomicEnrichScheduler = {
  /** A stop OMO recorded for this session: the debounce window restarts. */
  recorded(sessionId: string): void
  /** Runs any pending enrich now; resolves once the queued work settled. */
  flush(): Promise<void>
  dispose(): void
}

/**
 * Debounces `query enrich --change <HASH>` behind recorded stops. The hashes come from
 * `session show` for the sessions OMO itself recorded, so nothing outside OMO's own changes is
 * ever enriched, and each hash is enriched once. The first run probes the binary for `--change`;
 * without it the scheduler stays inert and warns once.
 */
export function createAtomicEnrichScheduler(options: AtomicEnrichSchedulerOptions): AtomicEnrichScheduler {
  const setTimer = options.setTimer ?? ((callback, ms) => setTimeout(callback, ms))
  const clearTimer = options.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>))
  const maxEnriched = options.maxEnriched ?? DEFAULT_MAX_ENRICHED
  const maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES
  const pendingSessions = new Set<string>()
  const sessionRetries = new Map<string, number>()
  const enriched = new Set<string>()
  let timer: unknown
  let supported: Promise<boolean> | undefined
  let warnedUnsupported = false
  let running: Promise<void> = Promise.resolve()
  let disposed = false

  function rememberEnriched(hash: string): void {
    if (enriched.has(hash)) return
    if (enriched.size >= maxEnriched) {
      const oldest = enriched.values().next().value
      if (oldest !== undefined) enriched.delete(oldest)
    }
    enriched.add(hash)
  }

  function scheduleIfPending(): void {
    if (disposed || pendingSessions.size === 0 || timer !== undefined) return
    timer = setTimer(fire, options.debounceMs)
  }

  function requeueTransient(sessions: readonly string[]): void {
    if (disposed) return
    for (const sessionId of sessions) {
      const attempts = (sessionRetries.get(sessionId) ?? 0) + 1
      if (attempts <= maxRetries) {
        sessionRetries.set(sessionId, attempts)
        pendingSessions.add(sessionId)
      } else {
        sessionRetries.delete(sessionId)
      }
    }
    scheduleIfPending()
  }

  async function probeSupported(): Promise<boolean> {
    if (supported === undefined) {
      supported = options.client.queryEnrichSupported({ cwd: options.cwd }).catch((error: unknown) => {
        supported = undefined
        throw error
      })
    }
    return supported
  }

  async function enrichPending(): Promise<void> {
    const sessions = [...pendingSessions]
    pendingSessions.clear()
    if (sessions.length === 0) return
    try {
      if (!(await probeSupported())) {
        if (!warnedUnsupported) options.warn("enrich_unsupported")
        warnedUnsupported = true
        for (const sessionId of sessions) sessionRetries.delete(sessionId)
        return
      }
      const hashes = new Set<string>()
      for (const sessionId of sessions) {
        const [, turns] = await options.client.sessionShow({ cwd: options.cwd, sessionId })
        for (const turn of turns) {
          for (const hash of turn.change_hashes) {
            if (typeof hash === "string" && hash.trim().length > 0 && !enriched.has(hash)) hashes.add(hash)
          }
          const absorbed =
            typeof turn.absorbed_into === "string"
              ? turn.absorbed_into
              : typeof turn.absorbed_change === "string"
                ? turn.absorbed_change
                : undefined
          if (absorbed !== undefined && absorbed.trim().length > 0 && !enriched.has(absorbed)) {
            hashes.add(absorbed)
          }
        }
      }
      const batch = [...hashes]
      if (batch.length > 0) {
        const isAbsorbedError = (error: unknown): boolean =>
          error instanceof AtomicError &&
          error.code === "command_failed" &&
          ABSORBED_OR_MISSING_CHANGE.test(error.diagnostic ?? error.message)
        try {
          await options.client.queryEnrich({ cwd: options.cwd, changes: batch })
          for (const hash of batch) rememberEnriched(hash)
        } catch (error) {
          if (!isAbsorbedError(error)) throw error
          if (batch.length === 1) {
            const single = batch[0]
            if (single !== undefined) rememberEnriched(single)
          } else {
            for (const hash of batch) {
              try {
                await options.client.queryEnrich({ cwd: options.cwd, changes: [hash] })
                rememberEnriched(hash)
              } catch (singleError) {
                if (isAbsorbedError(singleError)) {
                  rememberEnriched(hash)
                } else {
                  throw singleError
                }
              }
            }
          }
        }
      }
      for (const sessionId of sessions) sessionRetries.delete(sessionId)
    } catch (error) {
      const transient = !(error instanceof AtomicError) || error.retryable
      if (transient) requeueTransient(sessions)
      else for (const sessionId of sessions) sessionRetries.delete(sessionId)
      throw error
    }
  }

  function fire(): void {
    timer = undefined
    running = running
      .then(enrichPending)
      .catch((error: unknown) => options.warn(error instanceof AtomicError ? error.code : "unexpected_error"))
  }

  return {
    recorded(sessionId) {
      if (disposed) return
      sessionRetries.delete(sessionId)
      pendingSessions.add(sessionId)
      if (timer !== undefined) clearTimer(timer)
      timer = setTimer(fire, options.debounceMs)
    },
    async flush() {
      if (timer !== undefined) {
        clearTimer(timer)
        fire()
      }
      await running
    },
    dispose() {
      disposed = true
      if (timer !== undefined) clearTimer(timer)
      timer = undefined
      pendingSessions.clear()
      sessionRetries.clear()
    },
  }
}
