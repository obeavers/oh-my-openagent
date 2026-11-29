import {
  atomicCompletionOverrideCommand,
  parseAtomicCompletionOverride,
  summarizeAtomicCompletion,
} from "@oh-my-opencode/atomic-core"
import { getWorkForSession } from "../boulder-state"
import { createGoalController } from "../../hooks/goal/controller"
import { log } from "../../shared/logger"
import type { ActiveAtomicRuntime } from "./runtime"
import { readIntentAssignment } from "./session-state"

export type AtomicCompletionGate = <T>(intent: string, commit: () => T | Promise<T>) => Promise<T>

export function openCodeCompletionGate(runtime: ActiveAtomicRuntime): AtomicCompletionGate {
  return async (intent, commit) => (await runtime.workspaceService()).completion.complete(intent, commit)
}

export async function readOpenCodeCompletion(
  runtime: ActiveAtomicRuntime,
  binding: { readonly directory: string; readonly sessionId: string },
) {
  const { directory, sessionId } = binding
  const goal = createGoalController({ projectDir: directory }).getGoal(sessionId)
  const boulder = getWorkForSession(directory, sessionId)
  const repository = runtime.ready.repositoryRoot
  const intent = goal?.intent_id ?? boulder?.intent_id ?? (await readIntentAssignment(repository, sessionId))
  if (intent === undefined) return undefined
  const [status, intents] = await Promise.all([
    runtime.workspaceService().then((service) => service.completion.inspect(intent)),
    runtime.ready.client.intentList({ cwd: repository }),
  ])
  return { sessionId, ...summarizeAtomicCompletion(status, intents.find((item) => item.id === intent)?.status) }
}

type SidebarBinding = { readonly directory: string; readonly sessionId: string }
type SidebarStatus = Awaited<ReturnType<typeof readOpenCodeCompletion>>

/**
 * Serves the TUI mirror, which flushes on every streamed event and heartbeat. Each read scans the workspace
 * store and runs `atomic intent list`, so one read is shared while in flight, its result is reused for
 * `ttlMs`, and a read slower than `timeoutMs` yields the last known status instead of holding the flush.
 */
export function createOpenCodeSidebarStatus(
  read: (binding: SidebarBinding) => Promise<SidebarStatus>,
  options: { readonly ttlMs: number; readonly timeoutMs: number; readonly now?: () => number } = {
    ttlMs: 5000,
    timeoutMs: 1500,
  },
) {
  const now = options.now ?? Date.now
  let cached: { readonly key: string; readonly at: number; readonly value: SidebarStatus } | undefined
  let inflight: { readonly key: string; readonly promise: Promise<SidebarStatus> } | undefined
  return async (binding: SidebarBinding): Promise<SidebarStatus> => {
    const key = JSON.stringify([binding.directory, binding.sessionId])
    const known = cached?.key === key ? cached : undefined
    if (known !== undefined && now() - known.at < options.ttlMs) return known.value
    if (inflight?.key !== key) {
      const promise: Promise<SidebarStatus> = read(binding)
        .catch((error: unknown) => {
          if (!(error instanceof Error)) throw error
          log("[atomic] sidebar status unavailable", { sessionId: binding.sessionId, name: error.name })
          return undefined
        })
        .then((value) => {
          cached = { key, at: now(), value }
          return value
        })
        .finally(() => {
          if (inflight?.promise === promise) inflight = undefined
        })
      inflight = { key, promise }
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    const late = new Promise<SidebarStatus>((resolve) => {
      timer = setTimeout(() => resolve(known?.value), options.timeoutMs)
      timer.unref?.()
    })
    return Promise.race([inflight.promise, late]).finally(() => clearTimeout(timer))
  }
}

export async function approveOpenCodeCompletion(
  runtime: ActiveAtomicRuntime,
  binding: { readonly directory: string; readonly sessionId: string },
  args: string,
): Promise<string> {
  const approval = parseAtomicCompletionOverride(args)
  if (!approval) {
    return `Usage: /${atomicCompletionOverrideCommand} <intent> <blocker-revision>`
  }
  const { directory, sessionId } = binding
  const { intent, revision } = approval
  const goal = createGoalController({ projectDir: directory }).getGoal(sessionId)
  const boulder = getWorkForSession(directory, sessionId)
  const assigned = await readIntentAssignment(runtime.ready.repositoryRoot, sessionId)
  if (runtime.isSandbox || ![goal?.intent_id, boulder?.intent_id, assigned].includes(intent)) {
    return "Atomic completion override refused: no matching intent bound to this session."
  }
  const service = await runtime.workspaceService()
  return (await service.completion.approve(intent, revision, sessionId))
    ? `Completion override recorded for ${intent}; no workspace was modified.`
    : "Atomic completion override refused: blockers changed or cleared. Retry completion to refresh the request."
}
