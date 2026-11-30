import { createAtomicWhyInjector } from "@oh-my-opencode/atomic-core"
import type { Hooks } from "@opencode-ai/plugin"
import { log } from "../../shared/logger"
import type { ActiveAtomicRuntime } from "./runtime"

/**
 * Starts the why-card fetch when an edit begins and prepends the card once the tool returns, so the
 * lookup runs alongside the edit instead of delaying it. The card is read from the session's own
 * checkout, which is the sandbox for an isolated child.
 */
export function createOpenCodeWhyInjector(
  runtime: ActiveAtomicRuntime,
  directoryFor: (sessionId: string) => Promise<string | undefined>,
) {
  const { settings, checkoutRoot } = runtime
  const injector = createAtomicWhyInjector({
    client: runtime.ready.client,
    timeoutMs: settings.why_timeout_ms,
    vaultBudget: settings.context.enabled ? Math.min(1500, settings.context.budget_chars) : 0,
    warn: (code) => log("[atomic] Why reference skipped", { code }),
  })
  const pending = new Map<string, Map<string, Promise<string | undefined>>>()
  function forget(sessionID: string) {
    injector.forget(sessionID)
    pending.delete(sessionID)
  }
  const before: NonNullable<Hooks["tool.execute.before"]> = async (input, output) => {
    const { sessionID, callID, tool } = input
    const calls = pending.get(sessionID) ?? new Map<string, Promise<string | undefined>>()
    pending.set(sessionID, calls)
    const card = directoryFor(sessionID)
      .then((cwd) =>
        cwd === undefined
          ? undefined
          : injector.before({ sessionId: sessionID, repository: checkoutRoot, cwd, tool, input: output.args }),
      )
      .catch((error: unknown) => {
        log("[atomic] Why reference skipped", { code: error instanceof Error ? error.name : "unexpected_error" })
        return undefined
      })
    calls.set(callID, card)
    void card.then((value) => {
      if (value === undefined && calls.get(callID) === card) calls.delete(callID)
    })
  }
  const after: NonNullable<Hooks["tool.execute.after"]> = async ({ sessionID, callID }, output) => {
    const calls = pending.get(sessionID)
    const pendingCard = calls?.get(callID)
    if (pendingCard === undefined) return
    calls?.delete(callID)
    const card = await pendingCard
    if (card !== undefined) output.output = `${card}\n\n${output.output}`
  }
  return { before, after, forget }
}
