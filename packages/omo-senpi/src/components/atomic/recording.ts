import type { workspaceRecordingReceipt } from "./workspace-recording-receipt"
import { basename, dirname, join } from "node:path"
import {
  AtomicError,
  createAtomicRecordingCoordinator,
  createAtomicUsageLedger,
  resolveAtomicRecordingOwner,
  type AtomicClient,
  type AtomicContextService,
  type AtomicHookVerb,
  type AtomicRecordingJournal,
  type AtomicRecordingLock,
  type AtomicRecordingSession,
} from "@oh-my-opencode/atomic-core"
import {
  buildLockRecord,
  forgetLockRecord,
  markLockRecordReleased,
} from "@oh-my-opencode/team-core/team-state-store/lock-record"
import { publishLockRecord } from "@oh-my-opencode/team-core/team-state-store/lock-publish"
import { removeLockRecordIfUnchanged } from "@oh-my-opencode/team-core/team-state-store/lock-reclaim"
import { reapStaleLock } from "@oh-my-opencode/team-core/team-state-store/locks"
import type { ComponentLogger, SenpiExtensionAPI } from "../../extension/types"
import { readAtomicSession } from "./session"

const STALE_LOCK_MS = 300_000
// F3-Gate's paired Stop + end p99 was 2381.93 ms (2728.74 ms on rerun); 3500 ms leaves about 28% headroom.
const ATOMIC_LANE_DRAIN_MS = 3500
// Process quit shares 2 s across handlers; legacy memory reserves 1.5 s.
const ATOMIC_QUIT_DRAIN_MS = 250

function recordingLock(logger: ComponentLogger): AtomicRecordingLock {
  return async ({ checkout, timeoutMs, signal }) => {
    const deadline = performance.now() + timeoutMs
    const path = join(checkout, ".atomic", "omo-recording.lock")
    signal.throwIfAborted()
    const record = await buildLockRecord("omo-atomic")
    signal.throwIfAborted()
    if (performance.now() >= deadline || !(await publishLockRecord(path, record))) {
      if (!signal.aborted && performance.now() < deadline) await reapStaleLock(path, STALE_LOCK_MS)
      throw new AtomicError("lock_timeout", { operation: "recording lock", sideEffectsPossible: false })
    }
    return () => {
      markLockRecordReleased(record)
      void removeLockRecordIfUnchanged(path, record, STALE_LOCK_MS)
        .then((result) => {
          if (result === "removed" || result === "absent" || result === "changed") forgetLockRecord(record)
        })
        .catch(() => logger.warn("Atomic recording lock release failed"))
    }
  }
}

export function atomicRecordingOwner(
  preference: "auto" | "omo" | "external",
  installed: readonly string[],
  loaded: readonly string[] | undefined,
) {
  const candidates = loaded?.filter(
    (path) => /^atomic(?:[.-]|$)/i.test(basename(path)) || /^pi-atomic(?:[.-]|$)/i.test(basename(dirname(path))),
  )
  const known = candidates?.length === 1 && /^atomic-hooks\.[cm]?[jt]s$/i.test(basename(candidates[0] ?? ""))
  return resolveAtomicRecordingOwner(
    preference,
    candidates === undefined
      ? "ambiguous"
      : candidates.length === 0
        ? "none"
        : known && installed.includes("pi")
          ? "one"
          : "ambiguous",
  )
}

type Surface = NonNullable<ReturnType<typeof readAtomicSession>>

export function fields(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value))
    : {}
}

function numeric(value: unknown): number | undefined {
  return typeof value === "number" ? value : undefined
}

export function registerPiRecording(
  pi: Pick<SenpiExtensionAPI, "on" | "cwd">,
  options: {
    readonly client: AtomicClient
    readonly context: AtomicContextService
    readonly logger: ComponentLogger
    readonly checkout: string
    readonly repository: string
    readonly expectedCwd?: string
    readonly timeoutMs: number
    readonly journal: AtomicRecordingJournal
    readonly resolveOwner: (surface: Surface) => AtomicRecordingSession["owner"]
    readonly acquireLock?: AtomicRecordingLock
    readonly awaitShutdown?: boolean
    readonly receipt?: ReturnType<typeof workspaceRecordingReceipt>
    readonly onStopRecorded?: (sessionId: string) => void
  },
) {
  const outerLock = recordingLock(options.logger)
  const coordinator = createAtomicRecordingCoordinator({
    client: options.client,
    journal: options.journal,
    acquireLock: async (request) => {
      const start = performance.now()
      const release = await outerLock(request)
      if (options.acquireLock === undefined) return release
      try {
        const mutation = await options.acquireLock({
          ...request,
          timeoutMs: Math.max(0, request.timeoutMs - (performance.now() - start)),
        })
        return () => {
          mutation()
          release()
        }
      } catch (error) {
        release()
        throw error
      }
    },
    invalidateContext: options.context.invalidate,
    warn: ({ error }) =>
      options.logger.warn("Atomic recording failed", {
        code: error instanceof AtomicError ? error.code : "unexpected_error",
      }),
    ...(options.onStopRecorded === undefined
      ? {}
      : { onStopRecorded: (recorded: { readonly sessionId: string }) => options.onStopRecorded?.(recorded.sessionId) }),
  })
  let session: AtomicRecordingSession | undefined
  let turnId: string | undefined
  let turnNumber = 0
  let closing: Promise<void> | undefined
  let pendingPrompt: { readonly text: string; readonly previousId: string | undefined } | undefined
  const toolStarts = new Map<string, number>()
  const usage = createAtomicUsageLedger()
  let assistantMessages = 0

  function enqueue(verb: AtomicHookVerb<"pi">, surface: Surface, data: object, toolCallId?: string): void {
    if (session?.sessionId !== surface.id || session.cwd !== surface.cwd) return
    options.receipt?.invalidate()
    coordinator.enqueue(session, {
      agent: "pi",
      verb,
      turnId,
      toolCallId,
      payload: { session_id: surface.id, cwd: surface.cwd, timestamp: new Date().toISOString(), ...data },
    })
  }

  async function issueReceipt(current: AtomicRecordingSession, signal?: AbortSignal) {
    try {
      await options.receipt?.issue(current.sessionId, signal)
    } catch (error) {
      if (!signal?.aborted) options.logger.warn("Atomic member recording receipt unavailable", { error: String(error) })
    }
  }

  async function flushSession(current: AtomicRecordingSession) {
    if (await coordinator.flush(current)) await issueReceipt(current)
  }

  pi.on("session_start", (event, ctx) => {
    const surface = readAtomicSession(ctx)
    if (surface === undefined || surface.id === session?.sessionId || surface.cwd !== (options.expectedCwd ?? pi.cwd))
      return
    const owner = options.resolveOwner(surface)
    if (owner === "conflict" || owner === "unavailable") {
      options.logger.warn("Atomic recording unavailable", {
        code: owner === "conflict" ? "recording_owner_conflict" : "recording_owner_unknown",
      })
    }
    session = {
      agent: "pi",
      generation: 1,
      sessionId: surface.id,
      cwd: surface.cwd,
      checkout: options.checkout,
      repository: options.repository,
      timeoutMs: options.timeoutMs,
      owner,
    }
    if (owner === "omo") coordinator.restore(options.repository, options.checkout)
    coordinator.open(session)
    const source = fields(event)["source"] === "new" ? "new" : "startup"
    enqueue("session-start", surface, { source, model: surface.model, provider: surface.provider })
  })

  pi.on(
    "before_agent_start",
    (event, ctx) => {
      const surface = readAtomicSession(ctx)
      const { trigger, preview, prompt } = fields(event)
      if (preview === true || surface === undefined || session?.owner !== "omo") return
      pendingPrompt =
        trigger === "prompt" && typeof prompt === "string"
          ? { text: prompt, previousId: surface.userTurn()?.id }
          : undefined
    },
    { previewSafe: true, runs: "brain" },
  )

  function admitPersistedPrompt(surface: Surface): void {
    if (pendingPrompt === undefined) return
    const turn = surface.userTurn()
    if (turn === undefined || turn.id === pendingPrompt.previousId || turn.id === turnId) return
    turnId = turn.id
    turnNumber = turn.number
    enqueue("user-prompt", surface, { prompt: pendingPrompt.text, model: surface.model, provider: surface.provider })
    pendingPrompt = undefined
  }

  pi.on("message_end", (event) => {
    const message = fields(fields(event)["message"])
    if (message["role"] !== "assistant") return
    const reported = fields(message["usage"])
    const stopReason = message["stopReason"]
    usage.record(`assistant-${++assistantMessages}`, {
      input: numeric(reported["input"]),
      output: numeric(reported["output"]),
      cacheRead: numeric(reported["cacheRead"]),
      cacheWrite: numeric(reported["cacheWrite"]),
      costUsd: numeric(fields(reported["cost"])["total"]),
      finishReason: typeof stopReason === "string" ? stopReason : undefined,
    })
  })
  // The assistant begins only after the user message has a durable transcript entry.
  // This also covers process children that skip the native input hook.
  pi.on("message_start", (event, ctx) => {
    if (pendingPrompt === undefined || fields(fields(event)["message"])["role"] !== "assistant") return
    const surface = readAtomicSession(ctx)
    if (surface !== undefined) admitPersistedPrompt(surface)
  })
  pi.on("tool_execution_start", (event, ctx) => {
    const surface = readAtomicSession(ctx)
    const { toolName, toolCallId, args } = fields(event)
    if (surface === undefined || typeof toolName !== "string") return
    const id = typeof toolCallId === "string" ? toolCallId : undefined
    if (id !== undefined && !toolStarts.has(id)) toolStarts.set(id, performance.now())
    enqueue("before-tool", surface, { tool_name: toolName, tool_call_id: id, tool_input: args ?? {} }, id)
  })
  pi.on("tool_execution_end", (event, ctx) => {
    const surface = readAtomicSession(ctx)
    const { toolName, toolCallId, isError } = fields(event)
    if (surface === undefined || typeof toolName !== "string") return
    const id = typeof toolCallId === "string" ? toolCallId : undefined
    const start = id === undefined ? undefined : toolStarts.get(id)
    enqueue(
      "after-tool",
      surface,
      {
        tool_name: toolName,
        tool_call_id: id,
        status: isError === true ? "failed" : "completed",
        duration: start === undefined ? undefined : Math.round(performance.now() - start),
        modified_files: ["edit", "write", "bash"].includes(toolName),
      },
      id,
    )
  })
  pi.on(
    "agent_settled",
    (_event, ctx) => {
      const surface = readAtomicSession(ctx)
      if (surface === undefined) return
      admitPersistedPrompt(surface)
      enqueue("stop", surface, {
        turn_number: turnNumber,
        model: surface.model,
        provider: surface.provider,
        ...usage.stopFields(),
      })
      turnId = undefined
      toolStarts.clear()
      usage.clear()
      if (options.awaitShutdown === true && session !== undefined) return flushSession(session)
    },
    { hookLabel: "atomic.recording", settleDelivery: true },
  )
  pi.on("session_shutdown", (event, ctx) => {
    const { reason, closed } = fields(event)
    // Senpi also uses reason=quit for an explicit session close on a surviving host.
    const quitting = reason === "quit" && closed !== true
    const budget = quitting ? ATOMIC_QUIT_DRAIN_MS : ATOMIC_LANE_DRAIN_MS
    const deadline = performance.now() + budget
    const surface = readAtomicSession(ctx)
    if (surface !== undefined) enqueue("session-end", surface, { reason: "shutdown" })
    closing ??= coordinator.drain(Math.max(0, Math.ceil(deadline - performance.now()))).then(async (pending) => {
      const remaining = Math.floor(deadline - performance.now())
      if (pending.length !== 0 || session === undefined || options.receipt === undefined || remaining <= 0) return
      const controller = new AbortController()
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        await Promise.race([
          issueReceipt(session, controller.signal),
          new Promise<void>((resolve) => {
            timer = setTimeout(() => {
              controller.abort()
              resolve()
            }, remaining)
          }),
        ])
      } finally {
        clearTimeout(timer)
      }
    })
    if (!quitting || options.awaitShutdown === true) return closing
  })
  return {
    finish: () => closing,
    isHealthy: (sessionId: string, cwd: string) =>
      coordinator.isHealthy({
        repository: options.repository,
        agent: "pi",
        sessionId,
        cwd,
      }),
  }
}
