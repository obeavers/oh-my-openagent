import { mkdir, readFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import * as z from "zod"
import { createAtomicWorkspaceService, type AtomicReadyProbe } from "../../../../../atomic-core/src/index"
import type { ResolvedOmoAtomicPolicy } from "../../../../../omo-config-core/src/index"
import { logCodexHookError } from "./hook-error-log"
import { codexAtomicStateRoot, digest, errorCode, writePrivate } from "./runtime-state"

const DEFAULT_SWEEP_BUDGET_MS = 500
const DEFAULT_SWEEP_THROTTLE_MS = 5 * 60 * 1000
const sweepStampSchema = z.object({ at: z.number() })

export type SessionSweepOutcome = "swept" | "skipped" | "throttled" | "timed_out" | "error"

export async function runBoundedSessionSweep(input: {
  readonly probe: AtomicReadyProbe
  readonly policy: ResolvedOmoAtomicPolicy
  readonly home?: string
  readonly stateRoot?: string
  readonly budgetMs?: number
  readonly throttleMs?: number
  readonly now?: () => number
  readonly createService?: typeof createAtomicWorkspaceService
}): Promise<SessionSweepOutcome> {
  const { probe, policy } = input
  if (!policy.settings.isolation.enabled || !probe.capabilities.mutations || probe.identity !== "present") {
    return "skipped"
  }
  const now = input.now ?? (() => Date.now())
  const budgetMs = input.budgetMs ?? DEFAULT_SWEEP_BUDGET_MS
  const throttleMs = input.throttleMs ?? DEFAULT_SWEEP_THROTTLE_MS
  const stateRoot = input.stateRoot ?? codexAtomicStateRoot()
  const stampPath = join(stateRoot, `sweep-${digest(probe.repositoryRoot)}.json`)
  try {
    const existing = await readFile(stampPath, "utf8").catch((error: unknown) => {
      if (errorCode(error, "ENOENT")) return undefined
      throw error
    })
    if (existing !== undefined) {
      const parsed = sweepStampSchema.safeParse(JSON.parse(existing))
      if (parsed.success && now() - parsed.data.at < throttleMs) return "throttled"
    }
    await mkdir(stateRoot, { recursive: true, mode: 0o700 })
    await writePrivate(stampPath, JSON.stringify({ at: now() }))
  } catch (error) {
    await logCodexHookError("session-start-sweep", error, { root: stateRoot })
    return "error"
  }

  let service: Awaited<ReturnType<typeof createAtomicWorkspaceService>> | undefined
  try {
    const createService = input.createService ?? createAtomicWorkspaceService
    service = await createService({
      authorization: probe,
      home: input.home ?? homedir(),
      isolation: policy.settings.isolation,
      sandboxRoot: policy.settings.isolation.sandbox_root,
      timeoutMs: Math.min(budgetMs, policy.settings.isolation.timeout_ms),
      recorderHealthy: () => false,
      invalidateContext: () => undefined,
      warn: () => undefined,
    })
    const activeService = service
    const sweepRun = activeService.sweep().then(() => "swept" as const)
    void sweepRun.catch(() => undefined)
    const outcome = await Promise.race([sweepRun, delay(budgetMs, "timed_out" as const, { ref: false })])
    return outcome
  } catch (error) {
    await logCodexHookError("session-start-sweep", error, { root: stateRoot })
    return "error"
  } finally {
    service?.dispose()
  }
}
