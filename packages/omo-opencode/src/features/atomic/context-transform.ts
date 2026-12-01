import { AtomicError, formatAtomicContextReference } from "@oh-my-opencode/atomic-core"
import type { Hooks } from "@opencode-ai/plugin"
import {
  ContextCollector,
  createContextInjectorMessagesTransformHook,
  findLatestContextTarget,
} from "../context-injector"
import { log } from "../../shared/logger"
import type { ActiveAtomicRuntime } from "./runtime"

type Transform = NonNullable<Hooks["experimental.chat.messages.transform"]>

export function createAtomicContextTransform(
  runtime: Pick<ActiveAtomicRuntime, "settings" | "scope" | "context" | "sessionOperations">,
  session: {
    readonly directoryFor: (sessionId: string) => Promise<string | undefined>
    readonly filesFor: (sessionId: string) => readonly string[]
  },
) {
  const collector = new ContextCollector()
  const consume = createContextInjectorMessagesTransformHook(collector, "prt_synthetic_atomic")[
    "experimental.chat.messages.transform"
  ]
  const pending = new Map<string, { readonly id: string; readonly time: number; readonly abort: AbortController }>()
  const latest = new Map<string, { readonly id: string; readonly time: number; readonly content?: string }>()
  const warned = new Map<string, Set<string>>()

  const transform: Transform = async (input, output) => {
    const target = findLatestContextTarget(output.messages)
    if (target === undefined) return
    const { message, textIndex } = target
    const {
      sessionID,
      id,
      time: { created: time },
    } = message.info
    const part = message.parts[textIndex]
    if (part?.type !== "text" || !part.text.trim()) return

    const previous = latest.get(sessionID)
    if (previous?.id === id) {
      const syntheticId = `prt_synthetic_atomic_${sessionID}`
      if (previous.content !== undefined && !message.parts.some((existing) => existing.id === syntheticId)) {
        collector.register(sessionID, {
          source: "atomic",
          id: "vault-context",
          priority: "normal",
          content: previous.content,
        })
        await consume?.(input, output)
      }
      return
    }
    if (previous !== undefined && previous.time > time) return
    const inFlight = pending.get(sessionID)
    if (inFlight?.id === id || (inFlight !== undefined && inFlight.time > time)) return
    inFlight?.abort.abort()
    const entry = { id, time, abort: new AbortController() }
    pending.set(sessionID, entry)
    const signal = AbortSignal.any([entry.abort.signal, AbortSignal.timeout(runtime.settings.context.timeout_ms)])
    try {
      const cwd = await session.directoryFor(sessionID)
      if (cwd === undefined || signal.aborted) return
      const scope = await runtime.scope(cwd, signal)
      if (scope.needsReindex) warnOnce(sessionID, "stale_index")
      const operations = await runtime.sessionOperations(sessionID)
      const reference = await runtime.context.inject({
        scope,
        signal,
        sessionId: sessionID,
        query: part.text.slice(0, 4096),
        role: "agent" in message.info && typeof message.info.agent === "string" ? message.info.agent : undefined,
        intentId: operations.assignedIntent(),
        files: session.filesFor(sessionID),
      })
      if (signal.aborted || pending.get(sessionID) !== entry) return
      // Only a completed fetch settles the prompt, so a transient failure retries on the next transform.
      if (reference === undefined) {
        latest.set(sessionID, { id, time })
        return
      }
      const content = formatAtomicContextReference(reference)
      latest.set(sessionID, { id, time, content })
      collector.register(sessionID, {
        source: "atomic",
        id: "vault-context",
        priority: "normal",
        content,
      })
      await consume?.(input, output)
    } catch (error) {
      if (entry.abort.signal.aborted) return
      warnOnce(sessionID, error instanceof AtomicError ? error.code : "unexpected_error")
      if (!(error instanceof AtomicError && error.retryable)) latest.set(sessionID, { id, time })
    } finally {
      if (pending.get(sessionID) === entry) pending.delete(sessionID)
    }
  }

  function warnOnce(sessionId: string, code: string) {
    const codes = warned.get(sessionId) ?? new Set<string>()
    if (codes.has(code)) return
    codes.add(code)
    warned.set(sessionId, codes)
    log("[atomic] vault context skipped", { sessionId, code })
  }

  function forget(sessionId: string) {
    pending.get(sessionId)?.abort.abort()
    pending.delete(sessionId)
    latest.delete(sessionId)
    warned.delete(sessionId)
    collector.clear(sessionId)
  }

  return {
    transform,
    forget,
    dispose: () => {
      for (const sessionId of latest.keys()) forget(sessionId)
    },
  }
}
