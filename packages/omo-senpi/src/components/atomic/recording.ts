import type { workspaceRecordingReceipt } from "./workspace-recording-receipt"
import { basename, dirname } from "node:path"
import {
  AtomicError,
  atomicRecordingSettled,
  ATOMIC_LANE_DRAIN_MS,
  createAtomicUsageLedger,
  resolveAtomicRecordingOwner,
  type AtomicHookVerb,
  type AtomicRecordingEvent,
  type AtomicRecordingPort,
  type AtomicRecordingSession,
} from "@oh-my-opencode/atomic-core"
import type { ComponentLogger, SenpiExtensionAPI } from "../../extension/types"
import { readAtomicSession } from "./session"

// Process quit does not await this drain; the bound covers the measured 2729 ms p99 hook round trip.
export const ATOMIC_QUIT_DRAIN_MS = 3000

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

const MUTATING_TOOLS = new Set(["edit", "write", "bash", "apply_patch", "patch", "multiedit", "notebook_edit"])
const MAX_TOOL_IO_CHARS = 8192

function isMutatingTool(toolName: string): boolean {
  return MUTATING_TOOLS.has(toolName.toLowerCase())
}

function truncateText(value: string, maxChars = MAX_TOOL_IO_CHARS): string {
  return value.length <= maxChars ? value : `${value.slice(0, maxChars - 14)}...[truncated]`
}

function serializeBoundedToolInput(value: unknown): unknown {
  if (value === undefined) return {}
  try {
    const serialized = JSON.stringify(value)
    if (serialized === undefined) return {}
    if (serialized.length <= MAX_TOOL_IO_CHARS) return value
    return { truncated: true, preview: truncateText(serialized) }
  } catch {
    return { truncated: true }
  }
}

function serializeBoundedToolOutput(value: unknown): string | undefined {
  if (value === undefined) return undefined
  if (typeof value === "string") return truncateText(value)
  const record = fields(value)
  if (Array.isArray(record["content"])) {
    const parts = record["content"]
      .map((entry) => {
        const text = fields(entry)["text"]
        return typeof text === "string" ? text : undefined
      })
      .filter((entry): entry is string => entry !== undefined)
    if (parts.length > 0) return truncateText(parts.join("\n"))
  }
  try {
    const serialized = JSON.stringify(value)
    return serialized === undefined ? undefined : truncateText(serialized)
  } catch {
    return truncateText(String(value))
  }
}

export function isQuittingShutdown(event: unknown): boolean {
  const { reason, closed } = fields(event)
  // Senpi also uses reason=quit for an explicit session close on a surviving host.
  return reason === "quit" && closed !== true
}

async function raceWithinBudget(work: () => Promise<void> | void, timeoutMs: number): Promise<"settled" | "timed_out"> {
  if (timeoutMs <= 0) return "timed_out"
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      Promise.resolve()
        .then(work)
        .then(() => "settled" as const),
      new Promise<"timed_out">((resolve) => {
        timer = setTimeout(() => resolve("timed_out"), timeoutMs)
        timer.unref?.()
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

const DEGRADED_RECORDING_WARNING = "Atomic recording degraded for this session; turns may not be captured."

type BeforeSessionStartResult = { readonly alreadyStarted?: boolean } | void

type RecordedSessionState = {
  session: AtomicRecordingSession & { readonly sessionAlreadyStarted?: boolean }
  turnId: string | undefined
  turnNumber: number
  pendingPrompt: { readonly text: string; readonly previousId: string | undefined } | undefined
  readonly toolStarts: Map<string, { readonly startedAt: number; readonly toolInput: unknown }>
  readonly usage: ReturnType<typeof createAtomicUsageLedger>
  assistantMessages: number
  queue?: Promise<unknown>
}

function notifyUiWarning(eventCtx: unknown, message: string, logger: ComponentLogger): void {
  if (typeof eventCtx !== "object" || eventCtx === null || !("ui" in eventCtx)) return
  const ui = (eventCtx as { ui?: unknown }).ui
  if (typeof ui !== "object" || ui === null || !("notify" in ui)) return
  const notify = (ui as { notify?: unknown }).notify
  if (typeof notify !== "function") return
  try {
    Reflect.apply(notify, ui, [message, "warning"])
  } catch (error) {
    logger.debug?.("Atomic recording UI warning skipped", {
      error: error instanceof Error ? error.message : String(error),
    })
  }
}

export function registerPiRecording(
  pi: Pick<SenpiExtensionAPI, "on" | "cwd">,
  options: {
    readonly port: AtomicRecordingPort
    readonly beforeSessionStart?: (surface: Surface) => Promise<BeforeSessionStartResult> | BeforeSessionStartResult
    readonly beforeClose?: () => Promise<void> | void
    readonly close?: (budget: { timeoutMs: number }) => Promise<void>
    readonly lifecycleRunId?: string
    readonly logger: ComponentLogger
    readonly checkout: string
    readonly repository: string
    readonly expectedCwd?: string
    readonly timeoutMs: number
    readonly resolveOwner: (surface: Surface) => AtomicRecordingSession["owner"]
    readonly awaitShutdown?: boolean
    readonly receipt?: ReturnType<typeof workspaceRecordingReceipt>
    readonly onStopRecorded?: (sessionId: string) => void
    readonly onWarning?: (
      message: string,
      details: { readonly sessionId: string; readonly verb: AtomicHookVerb<"pi">; readonly reason: string },
    ) => void
  },
) {
  const sessions = new Map<string, RecordedSessionState>()
  const closingSessions = new Map<string, Promise<void>>()
  const warnedSessions = new Set<string>()
  let backendClose: Promise<void> | undefined

  function warnDegraded(
    sessionId: string,
    verb: AtomicHookVerb<"pi">,
    reason: string,
    eventCtx?: unknown,
  ): void {
    if (warnedSessions.has(sessionId)) return
    warnedSessions.add(sessionId)
    options.logger.warn(DEGRADED_RECORDING_WARNING, { sessionId, verb, reason })
    options.onWarning?.(DEGRADED_RECORDING_WARNING, { sessionId, verb, reason })
    notifyUiWarning(eventCtx, DEGRADED_RECORDING_WARNING, options.logger)
  }

  function dispatchEvent(
    state: RecordedSessionState,
    verb: AtomicHookVerb<"pi">,
    surface: Surface,
    data: object,
    toolCallId?: string,
    eventCtx?: unknown,
  ): Promise<void> {
    options.receipt?.invalidate()
    const current = state.session
    const event: AtomicRecordingEvent = {
      agent: "pi",
      verb,
      turnId: state.turnId,
      toolCallId,
      payload: { session_id: surface.id, cwd: surface.cwd, timestamp: new Date().toISOString(), ...data },
    }
    return options.port
      .record(current, event)
      .then(async (admission) => {
        if (admission === "ignored" && verb === "user-prompt") {
          warnDegraded(current.sessionId, verb, "user_prompt_ignored", eventCtx)
          return
        }
        if (verb !== "stop" || options.onStopRecorded === undefined) return
        // Enrichment reads the changes a stop recorded, so it is told once the port acknowledged that stop.
        if (await atomicRecordingSettled(options.port, current, options.timeoutMs)) {
          options.onStopRecorded(current.sessionId)
        }
      })
      .catch((error: unknown) => {
        const code = error instanceof AtomicError ? error.code : "unexpected_error"
        options.logger.warn("Atomic recording admission failed", { code })
        warnDegraded(current.sessionId, verb, code, eventCtx)
      })
  }

  function enqueue(
    verb: AtomicHookVerb<"pi">,
    surface: Surface,
    data: object,
    toolCallId?: string,
    eventCtx?: unknown,
  ): void {
    const state = sessions.get(surface.id)
    if (state === undefined || state.session.cwd !== surface.cwd || state.session.owner !== "omo") return
    const dispatch = () => dispatchEvent(state, verb, surface, data, toolCallId, eventCtx)
    if (state.queue !== undefined) {
      state.queue = state.queue.then(dispatch)
      return
    }
    void dispatch()
  }

  async function issueReceipt(current: AtomicRecordingSession, signal?: AbortSignal) {
    try {
      await options.receipt?.issue(current.sessionId, signal)
    } catch (error) {
      if (!signal?.aborted) options.logger.warn("Atomic member recording receipt unavailable", { error: String(error) })
    }
  }

  async function flushSession(state: RecordedSessionState) {
    if (state.queue !== undefined) await state.queue
    const receipt = await options.port.flush(state.session, { timeoutMs: options.timeoutMs })
    if (receipt.pending === 0 && !receipt.failure && !receipt.blocked) await issueReceipt(state.session)
  }

  pi.on("session_start", (event, ctx) => {
    const surface = readAtomicSession(ctx)
    if (surface === undefined || sessions.has(surface.id) || surface.cwd !== (options.expectedCwd ?? pi.cwd)) return
    const owner = options.resolveOwner(surface)
    if (owner === "conflict" || owner === "unavailable") {
      options.logger.warn("Atomic recording unavailable", {
        code: owner === "conflict" ? "recording_owner_conflict" : "recording_owner_unknown",
      })
    }
    const session: AtomicRecordingSession = {
      agent: "pi",
      generation: 1,
      sessionId: surface.id,
      cwd: surface.cwd,
      checkout: options.checkout,
      repository: options.repository,
      timeoutMs: options.timeoutMs,
      owner,
      lifecycleRunId: options.lifecycleRunId,
    }
    const eventFields = fields(event)
    const reason = eventFields["reason"]
    const source =
      reason === "reload" || reason === "resume"
        ? "resume"
        : eventFields["source"] === "new"
          ? "new"
          : "startup"
    const state: RecordedSessionState = {
      session,
      turnId: undefined,
      turnNumber: 0,
      pendingPrompt: undefined,
      toolStarts: new Map(),
      usage: createAtomicUsageLedger(),
      assistantMessages: 0,
    }
    sessions.set(surface.id, state)
    if (owner === "omo" && options.beforeSessionStart !== undefined) {
      const before = Promise.resolve()
        .then(() => options.beforeSessionStart?.(surface))
        .catch((error: unknown): BeforeSessionStartResult => {
          options.logger.warn("Atomic pre-session-start hook failed", {
            sessionId: surface.id,
            code: error instanceof AtomicError ? error.code : "unexpected_error",
          })
          return undefined
        })
      state.queue = before.then((result) => {
        if (result?.alreadyStarted === true) {
          state.session = { ...state.session, sessionAlreadyStarted: true }
          return
        }
        return dispatchEvent(
          state,
          "session-start",
          surface,
          { source, model: surface.model, provider: surface.provider },
          undefined,
          ctx,
        )
      })
      return state.queue.then(() => undefined)
    }
    enqueue("session-start", surface, { source, model: surface.model, provider: surface.provider }, undefined, ctx)
  })

  pi.on(
    "before_agent_start",
    (event, ctx) => {
      const surface = readAtomicSession(ctx)
      const { trigger, preview, prompt } = fields(event)
      const state = surface === undefined ? undefined : sessions.get(surface.id)
      if (preview === true || surface === undefined || state?.session.owner !== "omo") return
      state.pendingPrompt =
        trigger === "prompt" && typeof prompt === "string"
          ? { text: prompt, previousId: surface.userTurn()?.id }
          : undefined
    },
    { previewSafe: true, runs: "brain" },
  )

  function admitPersistedPrompt(surface: Surface, eventCtx?: unknown): void {
    const state = sessions.get(surface.id)
    if (state?.pendingPrompt === undefined) return
    const turn = surface.userTurn()
    if (turn === undefined || turn.id === state.pendingPrompt.previousId || turn.id === state.turnId) return
    state.turnId = turn.id
    state.turnNumber = turn.number
    enqueue(
      "user-prompt",
      surface,
      {
        prompt: state.pendingPrompt.text,
        model: surface.model,
        provider: surface.provider,
      },
      undefined,
      eventCtx,
    )
    state.pendingPrompt = undefined
  }

  pi.on("message_end", (event, ctx) => {
    const message = fields(fields(event)["message"])
    if (message["role"] !== "assistant") return
    const surface = readAtomicSession(ctx)
    const state =
      surface !== undefined
        ? sessions.get(surface.id)
        : sessions.size === 1
          ? sessions.values().next().value
          : undefined
    if (state === undefined) return
    const reported = fields(message["usage"])
    const stopReason = message["stopReason"]
    state.usage.record(`assistant-${++state.assistantMessages}`, {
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
    if (fields(fields(event)["message"])["role"] !== "assistant") return
    const surface = readAtomicSession(ctx)
    if (surface === undefined || sessions.get(surface.id)?.pendingPrompt === undefined) return
    admitPersistedPrompt(surface, ctx)
  })
  pi.on("tool_execution_start", (event, ctx) => {
    const surface = readAtomicSession(ctx)
    const { toolName, toolCallId, args } = fields(event)
    if (surface === undefined || typeof toolName !== "string") return
    const state = sessions.get(surface.id)
    if (state === undefined) return
    const id = typeof toolCallId === "string" ? toolCallId : undefined
    const boundedInput = serializeBoundedToolInput(args)
    if (id !== undefined && !state.toolStarts.has(id)) {
      state.toolStarts.set(id, { startedAt: performance.now(), toolInput: boundedInput })
    }
    enqueue("before-tool", surface, { tool_name: toolName, tool_call_id: id, tool_input: boundedInput }, id, ctx)
  })
  pi.on("tool_execution_end", (event, ctx) => {
    const surface = readAtomicSession(ctx)
    const { toolName, toolCallId, isError, result } = fields(event)
    if (surface === undefined || typeof toolName !== "string") return
    const state = sessions.get(surface.id)
    if (state === undefined) return
    const id = typeof toolCallId === "string" ? toolCallId : undefined
    const started = id === undefined ? undefined : state.toolStarts.get(id)
    if (id !== undefined) state.toolStarts.delete(id)
    const toolOutput = serializeBoundedToolOutput(result)
    enqueue(
      "after-tool",
      surface,
      {
        tool_name: toolName,
        tool_call_id: id,
        status: isError === true ? "failed" : "completed",
        duration: started === undefined ? undefined : Math.round(performance.now() - started.startedAt),
        modified_files: isMutatingTool(toolName),
        ...(started === undefined ? {} : { tool_input: started.toolInput }),
        ...(toolOutput === undefined ? {} : { tool_output: toolOutput }),
      },
      id,
      ctx,
    )
  })
  pi.on(
    "agent_settled",
    (_event, ctx) => {
      const surface = readAtomicSession(ctx)
      if (surface === undefined) return
      const state = sessions.get(surface.id)
      if (state === undefined) return
      admitPersistedPrompt(surface, ctx)
      enqueue(
        "stop",
        surface,
        {
          turn_number: state.turnNumber,
          model: surface.model,
          provider: surface.provider,
          ...state.usage.stopFields(),
        },
        undefined,
        ctx,
      )
      state.turnId = undefined
      state.toolStarts.clear()
      state.usage.clear()
      if (options.awaitShutdown === true) return flushSession(state)
    },
    { hookLabel: "atomic.recording", settleDelivery: true },
  )
  pi.on("session_shutdown", (event, ctx) => {
    const reload = fields(event)["reason"] === "reload"
    const quitting = !reload && isQuittingShutdown(event)
    const budget = quitting ? ATOMIC_QUIT_DRAIN_MS : ATOMIC_LANE_DRAIN_MS
    const deadline = performance.now() + budget
    const surface = readAtomicSession(ctx)
    const state = surface !== undefined ? sessions.get(surface.id) : undefined
    if (surface !== undefined && state !== undefined) {
      if (!reload) {
        enqueue("session-end", surface, { reason: "shutdown" }, undefined, ctx)
        warnedSessions.delete(surface.id)
      }
      sessions.delete(surface.id)
    }
    const current = state?.session
    const pendingQueue = state?.queue
    const shouldCloseBackend = quitting
    if (!shouldCloseBackend) {
      if (current === undefined) return
      const drain = (async () => {
        if (pendingQueue !== undefined) await pendingQueue
        const receipt = await options.port.flush(current, { timeoutMs: budget })
        const remaining = Math.floor(deadline - performance.now())
        if (options.receipt && !receipt.pending && !receipt.blocked && !receipt.failure && remaining > 0) {
          await issueReceipt(current, AbortSignal.timeout(remaining))
        }
      })().finally(() => {
        if (closingSessions.get(current.sessionId) === drain) closingSessions.delete(current.sessionId)
      })
      closingSessions.set(current.sessionId, drain)
      return drain
    }
    backendClose ??= (async () => {
      try {
        if (closingSessions.size > 0) {
          await Promise.allSettled([...closingSessions.values()])
        }
      } finally {
        if (options.beforeClose !== undefined) {
          const remaining = Math.floor(deadline - performance.now())
          const reserveForClose = Math.min(500, Math.floor(remaining / 2))
          const beforeCloseBudget = Math.max(0, remaining - reserveForClose)
          try {
            const outcome = await raceWithinBudget(() => options.beforeClose?.(), beforeCloseBudget)
            if (outcome === "timed_out") {
              options.logger.warn("Atomic pre-close flush timed out", { timeoutMs: beforeCloseBudget })
            }
          } catch (error) {
            options.logger.warn("Atomic pre-close flush failed", {
              error: error instanceof Error ? error.message : String(error),
            })
          }
        }
        await options.close?.({ timeoutMs: Math.max(0, Math.ceil(deadline - performance.now())) })
      }
    })()
    if (!quitting || options.awaitShutdown === true) return backendClose
  })
  return {
    finish: () => {
      if (backendClose !== undefined) return backendClose
      if (closingSessions.size === 0) return undefined
      return Promise.all([...closingSessions.values()]).then(() => undefined)
    },
    async flushParent(id: string) {
      const state = sessions.get(id)
      if (state === undefined) return false
      if (state.queue !== undefined) await state.queue
      const receipt = await options.port.flush(state.session, { timeoutMs: options.timeoutMs })
      return receipt.started && !receipt.blocked && !receipt.pending && !receipt.failure
    },
  }
}
