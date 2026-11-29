import {
  atomicCompletionOverrideCommand,
  parseAtomicCompletionOverride,
  summarizeAtomicCompletion,
} from "@oh-my-opencode/atomic-core"
import { getWorkForSession } from "../boulder-state"
import { createGoalController } from "../../hooks/goal/controller"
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
