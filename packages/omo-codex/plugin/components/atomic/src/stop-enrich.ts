import { setTimeout as delay } from "node:timers/promises"
import {
  AtomicError,
  atomicMutationRefusal,
  atomicRecordingSettled,
  createAtomicEnrichScheduler,
  type AtomicClient,
  type AtomicEnrichSchedulerOptions,
  type AtomicReadyProbe,
  type AtomicRecordingPort,
} from "../../../../../atomic-core/src/index"
import type { ResolvedOmoAtomicPolicy } from "../../../../../omo-config-core/src/index"
import { logCodexHookError } from "./hook-error-log"

const DEFAULT_STOP_ENRICH_BUDGET_MS = 2_500
const MAX_TRACKED_ENRICHED_HASHES = 256

export type StopEnrichResult = {
  readonly outcome: "enriched" | "skipped" | "timed_out" | "failed"
  readonly enriched: readonly string[]
}

export async function runBoundedStopEnrich(options: {
  readonly sessionId: string
  readonly cwd: string
  readonly probe: AtomicReadyProbe
  readonly policy: ResolvedOmoAtomicPolicy
  readonly recording?: Pick<AtomicRecordingPort, "flush">
  readonly previouslyEnriched?: readonly string[]
  readonly platform?: NodeJS.Platform
  readonly budgetMs?: number
  readonly logError?: (hook: string, error: unknown) => Promise<void>
  readonly createScheduler?: (opts: AtomicEnrichSchedulerOptions) => ReturnType<typeof createAtomicEnrichScheduler>
}): Promise<StopEnrichResult> {
  const existing = options.previouslyEnriched ?? []
  if (!options.policy.settings.enrich.enabled) {
    return { outcome: "skipped", enriched: existing }
  }
  if (atomicMutationRefusal(options.probe, options.platform ?? process.platform) !== undefined) {
    return { outcome: "skipped", enriched: existing }
  }
  const budgetMs = options.budgetMs ?? DEFAULT_STOP_ENRICH_BUDGET_MS
  const logError = options.logError ?? ((hook: string, error: unknown) => logCodexHookError(hook, error))
  const seen = new Set(existing)
  const newlyEnriched: string[] = []
  let scheduler: ReturnType<typeof createAtomicEnrichScheduler> | undefined

  try {
    if (options.recording !== undefined) {
      const settled = await Promise.race([
        atomicRecordingSettled(
          options.recording,
          { sessionId: options.sessionId, generation: 1 },
          Math.min(budgetMs, options.policy.settings.recording.timeout_ms),
        ),
        delay(budgetMs, "timed_out" as const, { ref: false }),
      ])
      if (settled === "timed_out") return { outcome: "timed_out", enriched: existing }
      if (!settled) return { outcome: "skipped", enriched: existing }
    }

    const baseClient: Pick<AtomicClient, "queryEnrichSupported" | "queryEnrich" | "sessionShow"> = options.probe.client
    const dedupClient: Pick<AtomicClient, "queryEnrichSupported" | "queryEnrich" | "sessionShow"> = {
      queryEnrichSupported: (call) => baseClient.queryEnrichSupported(call),
      sessionShow: async (call) => {
        const [session, turns] = await baseClient.sessionShow(call)
        return [
          session,
          turns.map((turn) => ({
            ...turn,
            change_hashes: turn.change_hashes.filter((hash) => !seen.has(hash)),
            ...(typeof turn.absorbed_into === "string" && seen.has(turn.absorbed_into)
              ? { absorbed_into: undefined }
              : {}),
            ...(typeof turn.absorbed_change === "string" && seen.has(turn.absorbed_change)
              ? { absorbed_change: undefined }
              : {}),
          })),
        ]
      },
      queryEnrich: async (call) => {
        const report = await baseClient.queryEnrich(call)
        if (call.changes) {
          for (const hash of call.changes) newlyEnriched.push(hash)
        }
        return report
      },
    }

    const createScheduler = options.createScheduler ?? createAtomicEnrichScheduler
    scheduler = createScheduler({
      client: dedupClient,
      cwd: options.cwd,
      debounceMs: 0,
      maxRetries: 0,
      warn: (code: string) => {
        void logError(
          "stop-enrich",
          new AtomicError("command_failed", { operation: "query enrich", sideEffectsPossible: false, message: code }),
        )
      },
    })
    scheduler.recorded(options.sessionId)
    const raced = await Promise.race([
      scheduler.flush().then(() => "done" as const),
      delay(budgetMs, "timed_out" as const, { ref: false }),
    ])
    const merged = [...new Set([...existing, ...newlyEnriched])].slice(-MAX_TRACKED_ENRICHED_HASHES)
    if (raced === "timed_out") {
      await logError(
        "stop-enrich",
        new AtomicError("timeout", { operation: "stop enrich", sideEffectsPossible: false }),
      )
      return { outcome: "timed_out", enriched: merged }
    }
    return { outcome: newlyEnriched.length > 0 ? "enriched" : "skipped", enriched: merged }
  } catch (error) {
    await logError("stop-enrich", error)
    const merged = [...new Set([...existing, ...newlyEnriched])].slice(-MAX_TRACKED_ENRICHED_HASHES)
    return { outcome: "failed", enriched: merged }
  } finally {
    scheduler?.dispose()
  }
}
