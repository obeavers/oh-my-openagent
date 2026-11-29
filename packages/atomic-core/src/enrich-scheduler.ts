import type { AtomicClient } from "./client"
import { AtomicError } from "./errors"

export type AtomicEnrichSchedulerOptions = {
  readonly client: Pick<AtomicClient, "queryEnrichSupported" | "queryEnrich" | "sessionShow">
  readonly cwd: string
  readonly debounceMs: number
  readonly warn: (code: string) => void
  readonly setTimer?: (callback: () => void, ms: number) => unknown
  readonly clearTimer?: (handle: unknown) => void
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
  const pendingSessions = new Set<string>()
  const enriched = new Set<string>()
  let timer: unknown
  let supported: Promise<boolean> | undefined
  let warnedUnsupported = false
  let running: Promise<void> = Promise.resolve()
  let disposed = false

  async function enrichPending(): Promise<void> {
    const sessions = [...pendingSessions]
    pendingSessions.clear()
    if (sessions.length === 0) return
    supported ??= options.client.queryEnrichSupported({ cwd: options.cwd }).catch(() => false)
    if (!(await supported)) {
      if (!warnedUnsupported) options.warn("enrich_unsupported")
      warnedUnsupported = true
      return
    }
    const hashes = new Set<string>()
    for (const sessionId of sessions) {
      const [, turns] = await options.client.sessionShow({ cwd: options.cwd, sessionId })
      for (const turn of turns) for (const hash of turn.change_hashes) if (!enriched.has(hash)) hashes.add(hash)
    }
    if (hashes.size === 0) return
    await options.client.queryEnrich({ cwd: options.cwd, changes: [...hashes] })
    for (const hash of hashes) enriched.add(hash)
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
    },
  }
}
