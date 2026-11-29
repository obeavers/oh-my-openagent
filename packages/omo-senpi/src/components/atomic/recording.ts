import type { workspaceRecordingReceipt } from "./workspace-recording-receipt"
import { basename, dirname } from "node:path"
import {
  AtomicError,
  atomicRecordingSettled,
  ATOMIC_LANE_DRAIN_MS,
  createAtomicUsageLedger,
  resolveAtomicRecordingOwner,
  type AtomicHookVerb,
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

export function registerPiRecording(
  pi: Pick<SenpiExtensionAPI, "on" | "cwd">,
  options: {
    readonly port: AtomicRecordingPort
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
  },
) {
  let session: AtomicRecordingSession | undefined
  let turnId: string | undefined
  let turnNumber = 0
  let closing: Promise<void> | undefined
  let pendingPrompt: { readonly text: string; readonly previousId: string | undefined } | undefined
  const toolStarts = new Map<string, number>()
  const usage = createAtomicUsageLedger()
  let assistantMessages = 0

  function enqueue(verb: AtomicHookVerb<"pi">, surface: Surface, data: object, toolCallId?: string): void {
    if (session?.sessionId !== surface.id || session.cwd !== surface.cwd || session.owner !== "omo") return
    options.receipt?.invalidate()
    const current = session
    void options.port
      .record(current, {
        agent: "pi",
        verb,
        turnId,
        toolCallId,
        payload: { session_id: surface.id, cwd: surface.cwd, timestamp: new Date().toISOString(), ...data },
      })
      .then(async () => {
        if (verb !== "stop" || options.onStopRecorded === undefined) return
        // Enrichment reads the changes a stop recorded, so it is told once the port acknowledged that stop.
        if (await atomicRecordingSettled(options.port, current, options.timeoutMs)) {
          options.onStopRecorded(current.sessionId)
        }
      })
      .catch((error: unknown) =>
        options.logger.warn("Atomic recording admission failed", {
          code: error instanceof AtomicError ? error.code : "unexpected_error",
        }),
      )
  }

  async function issueReceipt(current: AtomicRecordingSession, signal?: AbortSignal) {
    try {
      await options.receipt?.issue(current.sessionId, signal)
    } catch (error) {
      if (!signal?.aborted) options.logger.warn("Atomic member recording receipt unavailable", { error: String(error) })
    }
  }

  async function flushSession(current: AtomicRecordingSession) {
    const receipt = await options.port.flush(current, { timeoutMs: options.timeoutMs })
    if (receipt.pending === 0 && !receipt.failure && !receipt.blocked) await issueReceipt(current)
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
      lifecycleRunId: options.lifecycleRunId,
    }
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
    const current = session
    closing ??= (async () => {
      try {
        if (current && options.receipt && !quitting) {
          const receipt = await options.port.flush(current, { timeoutMs: budget })
          const remaining = Math.floor(deadline - performance.now())
          if (!receipt.pending && !receipt.blocked && !receipt.failure && remaining > 0)
            await issueReceipt(current, AbortSignal.timeout(remaining))
        }
      } finally {
        if (options.beforeClose !== undefined) {
          try {
            await options.beforeClose()
          } catch {
            // Best-effort pre-close flush must not skip closing the backend.
          }
        }
        await options.close?.({ timeoutMs: Math.max(0, Math.ceil(deadline - performance.now())) })
      }
    })()
    if (!quitting || options.awaitShutdown === true) return closing
  })
  return {
    finish: () => closing,
    async flushParent(id: string) {
      if (!session || session.sessionId !== id) return false
      const receipt = await options.port.flush(session, { timeoutMs: options.timeoutMs })
      return receipt.started && !receipt.blocked && !receipt.pending && !receipt.failure
    },
  }
}
