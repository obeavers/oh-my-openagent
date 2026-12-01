import { existsSync } from "node:fs"
import { realpath } from "node:fs/promises"
import { isAbsolute, join } from "node:path"
import {
  AtomicError,
  buildAtomicCompactionPacket,
  formatAtomicContextReference,
  createAtomicEditedFiles,
  createAtomicOperations,
  openAtomicOpLedger,
} from "../../../../../atomic-core/src/index"
import type { ResolvedOmoAtomicPolicy } from "../../../../../omo-config-core/src/index"
import { serializeAtomicCompaction, serializeAtomicPointer } from "./hook-output"
import { resolveManagedSandbox } from "./managed-recording"
import { codexRecordingState, type CodexBackendInvocation } from "./runtime-probe"
import { codexAtomicStateRoot, digest, type SessionState, withSession, writePrivate } from "./runtime-state"
import { runBoundedSessionSweep } from "./session-sweep"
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

type OperationsOptions = Parameters<typeof createAtomicOperations>[0]

export function openSessionOperations(input: {
  readonly sessionId: string
  readonly intent: string | undefined
  readonly client: OperationsOptions["client"]
  readonly context: OperationsOptions["context"]
  readonly repository: string
}) {
  return createAtomicOperations({
    client: input.client,
    context: input.context,
    sessionId: input.sessionId,
    opLedger: openAtomicOpLedger(join(codexAtomicStateRoot(), "ops"), {
      repository: input.repository,
      sessionId: input.sessionId,
    }),
    ...(input.intent === undefined ? {} : { assignedIntentId: input.intent }),
  })
}

export async function scopeFor(cwd: string, policy: Policy, invocation: CodexBackendInvocation) {
  const backend = await invocation.get(cwd, policy)
  const probe = backend.probe
  if (probe.kind === "unavailable") throw probe.error
  if (probe.kind !== "ready") {
    throw new AtomicError("unauthorized", { operation: "Codex component", sideEffectsPossible: false })
  }
  return { backend, probe, scope: await backend.scope(cwd) }
}

export async function runAtomicHook(
  hook: Hook,
  policy: Policy,
  invocation: CodexBackendInvocation,
  managedRecording = false,
  sweep: typeof runBoundedSessionSweep = runBoundedSessionSweep,
): Promise<string> {
  if (!policy.authorized || !isAbsolute(hook.cwd)) return ""
  const { hook_event_name: event, session_id: sessionId, turn_id: turnId } = hook
  if (event === "PreToolUse") return runCodexWhyInjector(hook, policy, invocation)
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
    const { backend, probe, scope } = await scopeFor(cwd, policy, invocation)
    const sameRepository = previous?.repository === scope.repository
    const sameCheckout = sameRepository && previous.cwd === cwd
    const state: SessionState = {
      cwd,
      repository: scope.repository,
      recording: managedRecording
        ? "omo"
        : codexRecordingState(policy, probe.hookInstalledAgents, {
            platform: process.platform,
            capabilities: probe.capabilities,
            identity: probe.identity,
            backendMode: backend.mode,
            hasRecordingPort: backend.recording !== undefined,
          }),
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
      if (event === "SessionStart" && !compactStart) {
        await sweep({ probe, policy })
      }
      return compactStart ? serializeAtomicCompaction("SessionStart", packet) : ""
    }
    const query = hook.prompt?.trim().replace(/\s+/g, " ").slice(0, 4096)
    const files = state.edited ?? []
    const context = backend.context(settings, () => undefined)
    const reference = await context.inject({ scope, sessionId, intentId: state.intent, query, files })
    const key = reference && digest(JSON.stringify([reference.cacheKey, reference.reference]))
    if (reference) {
      if (key !== previous?.cached?.key || !existsSync(store.contextPath))
        await writePrivate(store.contextPath, formatAtomicContextReference({ ...reference, stale: false }))
    } else await store.clearContext()
    await store.save({
      ...state,
      seen: [...state.seen.slice(-255), turnId],
      cached: key ? { key } : undefined,
    })
    return serializeAtomicPointer({
      sessionId,
      recording: state.recording,
      stale: scope.needsReindex,
      packet,
      ...(reference ? { contextPath: store.contextPath } : {}),
    })
  })
}

export async function executeAtomicTool(input: {
  readonly sessionId: string
  readonly backend: CodexBackendInvocation
  readonly tool: string
  readonly args: unknown
  readonly mutation: boolean
  readonly policy: Policy
  readonly cwd?: string
  readonly home?: string
  readonly nonce?: string
}) {
  if (!input.policy.authorized) {
    throw new AtomicError("unauthorized", { operation: "Codex component", sideEffectsPossible: false })
  }
  const cwd = await realpath(input.cwd ?? process.cwd())
  return withSession(input.sessionId, async (store) => {
    const state = await store.read()
    if (!state || state.ended) {
      throw new AtomicError("ownership_mismatch", { operation: "Codex session", sideEffectsPossible: false })
    }
    const { backend, probe, scope } = await scopeFor(cwd, input.policy, input.backend)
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
    const ownedSandbox = Boolean(
      await resolveManagedSandbox({
        sessionId: input.sessionId,
        checkout: scope.repository,
        nonce: input.nonce ?? process.env["OMO_ATOMIC_MEMBER_LAUNCH"],
        client: probe.client,
        sandboxRoot: input.policy.settings.isolation.sandbox_root,
        home: input.home,
      }).catch(() => undefined),
    )
    const operations = openSessionOperations({
      sessionId: input.sessionId,
      intent: state.intent,
      client: probe.client,
      context: backend.context(input.policy.settings.context, () => undefined),
      repository: scope.repository,
    })
    const result = await operations.execute({ tool: input.tool, input: input.args, scope, ownedSandbox })
    const intent = operations.assignedIntent()
    if (intent !== state.intent) await store.save({ ...state, cached: undefined, intent })
    return result
  })
}
