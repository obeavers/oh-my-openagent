import { existsSync } from "node:fs"
import { realpath } from "node:fs/promises"
import { isAbsolute } from "node:path"
import {
  AtomicError,
  buildAtomicCompactionPacket,
  createAtomicContextService,
  createAtomicEditedFiles,
  createAtomicOperations,
  formatAtomicContextReference,
} from "../../../../../atomic-core/src/index"
import type { ResolvedOmoAtomicPolicy } from "../../../../../omo-config-core/src/index"
import { serializeAtomicCompaction, serializeAtomicPointer } from "./hook-output"
import { codexRecordingState, probeCodexAtomic } from "./runtime-probe"
import { digest, type SessionState, withSession, writePrivate } from "./runtime-state"
import { runCodexWhyInjector } from "./why-injector"

type Policy = ResolvedOmoAtomicPolicy
type Hook = {
  readonly session_id: string
  readonly cwd: string
  readonly hook_event_name: string
  readonly source?: string | undefined
  readonly turn_id?: string | undefined
  readonly prompt?: string | undefined
  readonly tool_name?: string | undefined
  readonly tool_input?: unknown
}

async function scopeFor(cwd: string, policy: Policy) {
  const probe = await probeCodexAtomic(cwd, policy)
  if (probe.kind === "unavailable") throw probe.error
  if (probe.kind !== "ready") {
    throw new AtomicError("unauthorized", { operation: "Codex component", sideEffectsPossible: false })
  }
  const status = await probe.client.status({ cwd })
  return {
    probe,
    scope: {
      cwd,
      repository: await realpath(status.repository_root),
      view: status.view,
      state: status.state,
      clean: status.clean,
      needsReindex: status.needs_reindex,
    },
  }
}

export async function runAtomicHook(hook: Hook, policy: Policy, managedRecording = false): Promise<string> {
  if (!policy.authorized || !isAbsolute(hook.cwd)) return ""
  const { hook_event_name: event, session_id: sessionId, turn_id: turnId } = hook
  if (event === "PreToolUse") return runCodexWhyInjector(hook, policy)
  if (event === "PostCompact") {
    if (!policy.settings.context.enabled) return ""
    return withSession(sessionId, async (store) => {
      const state = await store.read()
      if (state && !state.ended && state.cwd === (await realpath(hook.cwd))) {
        await store.save({ ...state, compacted: true })
      }
      return ""
    })
  }
  if (event === "SessionEnd") {
    return withSession(sessionId, async (store) => {
      const state = await store.read()
      if (!state || state.cwd !== (await realpath(hook.cwd))) return ""
      await store.save({ ...state, ended: true, cached: undefined })
      await store.clearContext()
      return ""
    })
  }
  if (event === "PostToolUse") {
    if (!hook.tool_name || !policy.settings.context.enabled) return ""
    const tool = hook.tool_name
    return withSession(sessionId, async (store) => {
      const state = await store.read()
      const cwd = await realpath(hook.cwd)
      if (!state || state.ended || state.cwd !== cwd) return ""
      const edited = createAtomicEditedFiles(undefined, state.edited)
      edited.note({ repository: state.repository, cwd, tool, input: hook.tool_input })
      const files = [...edited.list()]
      if (files.join("\0") !== (state.edited ?? []).join("\0")) await store.save({ ...state, edited: files })
      return ""
    })
  }
  if (event !== "SessionStart" && (event !== "UserPromptSubmit" || !turnId || hook.prompt === undefined)) return ""
  return withSession(sessionId, async (store) => {
    const cwd = await realpath(hook.cwd)
    const previous = await store.read()
    const compactStart = event === "SessionStart" && hook.source === "compact" && policy.settings.context.enabled
    if (
      event === "SessionStart" &&
      !compactStart &&
      previous &&
      previous.cwd === cwd &&
      (!previous.ended || hook.source !== "resume")
    )
      return ""
    if (event === "UserPromptSubmit" && (previous?.ended || (turnId && previous?.seen.includes(turnId)))) return ""
    const { probe, scope } = await scopeFor(cwd, policy)
    const sameRepository = previous?.repository === scope.repository
    const sameCheckout = sameRepository && previous.cwd === cwd
    const state: SessionState = {
      cwd,
      repository: scope.repository,
      recording: managedRecording ? "omo" : codexRecordingState(policy),
      ended: false,
      seen: sameRepository ? previous.seen : [],
      intent: sameRepository ? previous.intent : undefined,
      edited: sameRepository ? previous.edited : undefined,
    }
    const settings = policy.settings.context
    const packet =
      compactStart || (sameCheckout && previous.compacted && settings.enabled)
        ? await buildAtomicCompactionPacket({
            client: probe.client,
            policy: settings,
            scope,
            sessionId,
            harness: "codex",
            intentId: sameCheckout && !previous.ended ? state.intent : undefined,
            signal: AbortSignal.timeout(settings.timeout_ms),
            jsonBudgetBytes: compactStart ? 3900 : 2400,
          })
        : undefined
    if (event === "SessionStart" || turnId === undefined) {
      if (compactStart && sameCheckout && !previous.ended) {
        await store.save({ ...previous, compacted: undefined })
        return serializeAtomicCompaction("SessionStart", packet)
      }
      await store.clearContext()
      await store.save(state)
      return compactStart ? serializeAtomicCompaction("SessionStart", packet) : ""
    }
    const query = hook.prompt?.trim().replace(/\s+/g, " ").slice(0, 4096)
    const files = state.edited ?? []
    const context = createAtomicContextService({ client: probe.client, policy: settings, warn: () => undefined })
    const request = { scope, sessionId, intentId: state.intent, query, files }
    const prepared = settings.enabled
      ? await context.prepare(request).catch((error: unknown) => {
          if (!(error instanceof AtomicError)) throw error
          return undefined
        })
      : undefined
    const key =
      prepared === undefined || settings.cache_ttl_ms === 0
        ? undefined
        : digest(JSON.stringify([prepared.key, settings.cache_ttl_ms]))
    const cached =
      key !== undefined &&
      sameRepository &&
      previous.cached?.key === key &&
      previous.cached.expiresAt > Date.now() &&
      existsSync(store.contextPath)
        ? previous.cached
        : undefined
    const reference = cached || prepared === undefined ? undefined : await context.inject(request, prepared)
    if (reference) await writePrivate(store.contextPath, formatAtomicContextReference({ ...reference, stale: false }))
    else if (!cached) await store.clearContext()
    await store.save({
      ...state,
      seen: [...state.seen.slice(-255), turnId],
      cached: reference && key !== undefined ? { key, expiresAt: Date.now() + settings.cache_ttl_ms } : cached,
    })
    return serializeAtomicPointer({
      sessionId,
      recording: state.recording,
      stale: scope.needsReindex,
      packet,
      ...(reference || cached ? { contextPath: store.contextPath } : {}),
    })
  })
}

export async function executeAtomicTool(input: {
  readonly sessionId: string
  readonly tool: string
  readonly args: unknown
  readonly mutation: boolean
  readonly policy: Policy
}) {
  if (!input.policy.authorized) {
    throw new AtomicError("unauthorized", { operation: "Codex component", sideEffectsPossible: false })
  }
  const cwd = await realpath(process.cwd())
  return withSession(input.sessionId, async (store) => {
    const state = await store.read()
    if (!state || state.ended) {
      throw new AtomicError("ownership_mismatch", { operation: "Codex session", sideEffectsPossible: false })
    }
    const { probe, scope } = await scopeFor(cwd, input.policy)
    if (scope.repository !== state.repository) {
      throw new AtomicError("ownership_mismatch", { operation: "Codex session repository", sideEffectsPossible: false })
    }
    if (input.mutation) {
      if (!probe.capabilities.mutations) {
        throw new AtomicError(process.platform === "win32" ? "unsupported_platform" : "version_unsupported", {
          operation: "Codex tool",
          sideEffectsPossible: false,
        })
      }
      if (probe.identity === "missing") {
        throw new AtomicError("identity_missing", { operation: "Codex tool", sideEffectsPossible: false })
      }
      await store.clearContext()
      await store.save({ ...state, cached: undefined })
    }
    const context = createAtomicContextService({
      client: probe.client,
      policy: input.policy.settings.context,
      warn: () => undefined,
    })
    const operations = createAtomicOperations({
      client: probe.client,
      context,
      sessionId: input.sessionId,
      ...(state.intent === undefined ? {} : { assignedIntentId: state.intent }),
    })
    const result = await operations.execute({ tool: input.tool, input: input.args, scope })
    const intent = operations.assignedIntent()
    if (intent !== state.intent) await store.save({ ...state, cached: undefined, intent })
    return result
  })
}
