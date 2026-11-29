import { createAtomicWhyInjector } from "@oh-my-opencode/atomic-core"
import type { Hooks } from "@opencode-ai/plugin"
import { log } from "../../shared/logger"
import type { ActiveAtomicRuntime } from "./runtime"

export function createOpenCodeWhyInjector(runtime: ActiveAtomicRuntime, cwd: string) {
  const { settings, checkoutRoot } = runtime
  const injector = createAtomicWhyInjector({
    client: runtime.ready.client,
    timeoutMs: settings.why_timeout_ms,
    vaultBudget: settings.context.enabled ? Math.min(1500, settings.context.budget_chars) : 0,
    warn: (code) => log("[atomic] Why reference skipped", { code }),
  })
  const pending = new Map<string, Map<string, string>>()
  function forget(sessionID: string) {
    injector.forget(sessionID)
    pending.delete(sessionID)
  }
  const before: NonNullable<Hooks["tool.execute.before"]> = async (input, output) => {
    const { sessionID, callID, tool } = input
    const card = await injector.before({
      sessionId: sessionID,
      repository: checkoutRoot,
      cwd,
      tool,
      input: output.args,
    })
    if (card === undefined) return
    const calls = pending.get(sessionID) ?? new Map<string, string>()
    pending.set(sessionID, calls)
    calls.set(callID, card)
  }
  const after: NonNullable<Hooks["tool.execute.after"]> = async ({ sessionID, callID }, output) => {
    const calls = pending.get(sessionID)
    const card = calls?.get(callID)
    if (card === undefined) return
    calls?.delete(callID)
    output.output = `${card}\n\n${output.output}`
  }
  return { before, after, forget }
}
