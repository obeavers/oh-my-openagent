import { realpath } from "node:fs/promises"
import { homedir } from "node:os"
import { createIntentKickoff, openAtomicWorkspaceCompletion } from "../../../../../atomic-core/src/index"
import type { ResolvedOmoAtomicPolicy } from "../../../../../omo-config-core/src/index"
import type { CodexBackendInvocation } from "./runtime-probe"
import { openSessionOperations, scopeFor } from "./runtime"
import { withSession } from "./runtime-state"

type LoopInput = {
  readonly sessionId: string
  readonly policy: ResolvedOmoAtomicPolicy
  readonly backend: CodexBackendInvocation
}

export async function kickoffLoopIntent(input: LoopInput & { readonly title: string }): Promise<string | undefined> {
  const cwd = await realpath(process.cwd())
  return withSession(input.sessionId, async (store) => {
    const state = await store.read()
    if (!state || state.ended) return undefined
    if (state.intent !== undefined) return state.intent
    const { backend, probe, scope } = await scopeFor(cwd, input.policy, input.backend)
    if (scope.repository !== state.repository || !probe.capabilities.mutations || probe.identity !== "present")
      return undefined
    const operations = openSessionOperations({
      sessionId: input.sessionId,
      intent: undefined,
      client: probe.client,
      context: backend.context(input.policy.settings.context, () => undefined),
      repository: scope.repository,
    })
    const kickoff = createIntentKickoff(probe.client, (_session, code) =>
      process.stderr.write(`[atomic] Intent kickoff skipped: ${code}\n`),
    )
    return kickoff.start(input.sessionId, input.title, async () => ({
      operations,
      scope,
      save: (intent) => store.save({ ...state, cached: undefined, intent }),
    }))
  })
}

export async function completeLoopIntent(
  input: LoopInput & { readonly intent: string; readonly commit: () => Promise<void> },
): Promise<void> {
  const cwd = await realpath(process.cwd())
  const { scope } = await scopeFor(cwd, input.policy, input.backend)
  const completion = await openAtomicWorkspaceCompletion({ home: homedir(), repository: scope.repository })
  await completion.complete(input.intent, input.commit)
}
