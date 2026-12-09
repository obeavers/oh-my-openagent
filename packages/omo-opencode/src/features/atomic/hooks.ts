import {
  AtomicError,
  createAtomicEditedFiles,
  createAtomicUsageLedger,
  atomicRecordingSettled,
  createAtomicEnrichScheduler,
  forkAtomicChildSession,
  type AtomicEditedFiles,
  type AtomicHookVerb,
  type AtomicRecordingEvent,
  type AtomicRecordingSession,
  type AtomicUsageLedger,
} from "@oh-my-opencode/atomic-core"
import type { Hooks } from "@opencode-ai/plugin"
import { realpath } from "node:fs/promises"
import type { PluginContext } from "../../plugin/types"
import { hasInternalNoReplyMarker, isRealUserTextPart, stripInternalInitiatorMarkers } from "../../shared"
import { log } from "../../shared/logger"
import { createOpenCodeBatchTransactions } from "./batch-transaction"
import { createAtomicCompactionReader } from "./compaction"
import { createAtomicContextTransform } from "./context-transform"
import { createOpenCodeIntentProjection } from "./intent-projection"
import { reviewAtomicSession, rewindAtomicSession } from "./operation-call"
import { createOpenCodeRecordingFiles } from "./recording-files"
import type { ActiveAtomicRuntime } from "./runtime"
import {
  bindWorkspaceRecording,
  closeWorkspaceRecording,
  takeWorkspaceBootstrap,
  trackWorkspaceBinding,
} from "./workspace-recording"

type NativeEvent = Parameters<NonNullable<Hooks["event"]>>[0]["event"]
type Turn = {
  readonly id: string
  readonly model: string | null
  readonly provider: string | null
  readonly number: number
  readonly assistants: Set<string>
  readonly files: ReturnType<typeof createOpenCodeRecordingFiles>
  readonly usage: AtomicUsageLedger
}
type Session = {
  readonly directory: Promise<string | undefined>
  readonly recording?: Promise<
    | {
        readonly session: AtomicRecordingSession
        readonly enqueue: (event: AtomicRecordingEvent) => Promise<unknown>
        readonly explicitFiles: boolean
        readonly parentSessionId?: string
        readonly settleDeletedTask?: () => Promise<void>
      }
    | undefined
  >
  readonly seen: Set<string>
  readonly tools: Map<string, string>
  readonly edited: AtomicEditedFiles
  queue: Promise<unknown>
  turn?: Turn
}

export function createOpenCodeAtomicHooks(options: {
  readonly runtime: ActiveAtomicRuntime
  readonly ctx: Pick<PluginContext, "client" | "directory">
  readonly contextEnabled: boolean
  readonly recordingEnabled: boolean
  readonly teamIsolationEnabled?: boolean
}) {
  const { runtime, ctx } = options
  const sessions = new Map<string, Session>()
  const deleted = new Set<string>()
  const syntheticStopSessions = new Set<string>()
  const initializing = new Set<Promise<unknown>>()
  let closed = false
  const enrichEnabled = runtime.settings.enrich.enabled && runtime.mutationRefusal === undefined
  // A sandbox session records into its own checkout, so enrichment reads that checkout too.
  const enrichers = new Map<string, ReturnType<typeof createAtomicEnrichScheduler>>()
  function enrichFor(checkout: string) {
    let scheduler = enrichers.get(checkout)
    if (scheduler === undefined) {
      scheduler = createAtomicEnrichScheduler({
        client: runtime.ready.client,
        cwd: checkout,
        debounceMs: runtime.settings.enrich.debounce_ms,
        warn: (code) => log("[atomic] query enrich skipped", { code }),
      })
      enrichers.set(checkout, scheduler)
    }
    return scheduler
  }
  const recording =
    options.recordingEnabled && runtime.ready.identity === "present" ? runtime.backend.recording : undefined
  const context =
    options.contextEnabled && runtime.settings.context.enabled
      ? createAtomicContextTransform(runtime, {
          directoryFor: async (sessionId) => getSession(sessionId)?.directory,
          filesFor: (sessionId) => sessions.get(sessionId)?.edited.list() ?? [],
        })
      : undefined

  const batches = createOpenCodeBatchTransactions(runtime, async (sessionId) => getSession(sessionId)?.directory)
  const intentProjection = runtime.isSandbox
    ? undefined
    : createOpenCodeIntentProjection({
        client: runtime.ready.client,
        cwd: ctx.directory,
      })

  function scheduleIntentProjection() {
    if (intentProjection === undefined || closed) return
    const task = intentProjection.projectActiveWorks().catch((error: unknown) =>
      log("[atomic] OpenCode intent projection failed", {
        error: error instanceof Error ? error.message : String(error),
      }),
    )
    initializing.add(task)
    void task.finally(() => initializing.delete(task))
  }

  function getSession(
    sessionId: string,
    observedDirectory = runtime.isSandbox ? ctx.directory : undefined,
    observedParent?: string,
  ): Session | undefined {
    if (closed || deleted.has(sessionId)) return undefined
    const existing = sessions.get(sessionId)
    if (existing !== undefined) return existing
    const info =
      observedDirectory === undefined
        ? ctx.client.session
            .get({ path: { id: sessionId }, signal: AbortSignal.timeout(1000) })
            .then((response) => response.data)
            .catch(() => undefined)
        : Promise.resolve({ directory: observedDirectory, parentID: observedParent })
    let sessionRef: Session | undefined
    const directory = info.then((value) => value?.directory)
    const binding =
      recording === undefined
        ? undefined
        : directory
            .then(async (observed) => {
              if (observed === undefined) return undefined
              // The recorder keys turns by the physical path, the same form the parent settle compares.
              const cwd = await realpath(observed).catch(() => observed)
              const scope = await runtime.scope(cwd, AbortSignal.timeout(runtime.settings.recording.timeout_ms))
              const owner = await runtime.recordingOwner(ctx.client, cwd)
              if (owner === "conflict" || owner === "unavailable")
                log("[atomic] OpenCode recording unavailable", {
                  sessionId,
                  code: owner === "conflict" ? "recording_owner_conflict" : "recording_owner_unknown",
                })
              if (owner !== "omo") return undefined
              const sessionInfo = await info
              const parent = !scope.workspace ? sessionInfo?.parentID : undefined
              const repository = runtime.ready.repositoryRoot
              const session: AtomicRecordingSession = {
                agent: "opencode",
                sessionId,
                generation: 1,
                cwd,
                repository,
                checkout: repository,
                owner,
                timeoutMs: runtime.settings.recording.timeout_ms,
              }
              // Isolated lifecycle workspaces link parent lineage via atomic agent lifecycle
              // (owner_session_id + work_item_id); session fork would clone parent turns and
              // their change_hashes into the child ledger, polluting the workspace receipt.
              const forkChildLineage = async () => {
                if (!parent || parent === sessionId) return
                await forkAtomicChildSession({
                  client: runtime.ready.client,
                  cwd: repository,
                  parentSessionId: parent,
                  childSessionId: sessionId,
                  signal: AbortSignal.timeout(runtime.settings.recording.timeout_ms),
                  warn: (reason, error) =>
                    log("[atomic] OpenCode child session fork skipped", {
                      sessionId,
                      parentSessionId: parent,
                      reason,
                      code: error instanceof AtomicError ? error.code : "unexpected_error",
                    }),
                })
              }
              if (scope.workspace !== undefined) {
                const child = scope.workspace.owner.child
                if (child?.kind !== "host-session" || child.session_path !== sessionId) {
                  log("[atomic] Sandbox recorder has no matching child ownership", {
                    sessionId,
                    workspaceId: scope.workspace.workspace_id,
                  })
                  return undefined
                }
                const lane = bindWorkspaceRecording(runtime, session, scope.workspace, {
                  forceCloseTurn: async () => {
                    if (sessionRef !== undefined) closeTurnForStop(sessionId, sessionRef, false)
                  },
                  flushQueue: async () => {
                    await sessionRef?.queue.catch(() => undefined)
                  },
                })
                log("[atomic] Sandbox recording binding", {
                  sessionId,
                  workspaceId: scope.workspace.workspace_id,
                  bound: lane !== undefined,
                })
                if (lane === undefined) return undefined
                return {
                  session: lane.session,
                  enqueue: lane.enqueue,
                  explicitFiles: false,
                  settleDeletedTask: () => lane.settleDeletedTask(),
                }
              }
              const explicitFiles = await runtime.ready.client
                .supportsCapability("explicit_files_v1_opencode")
                .catch((error: unknown) => {
                  log("[atomic] OpenCode file snapshot probe failed", {
                    sessionId,
                    code: error instanceof AtomicError ? error.code : "unexpected_error",
                  })
                  return false
                })
              await forkChildLineage()
              return {
                session,
                explicitFiles: explicitFiles === true,
                ...(parent ? { parentSessionId: parent } : {}),
                enqueue: (event: AtomicRecordingEvent) => recording.record(session, event),
              }
            })
            .catch((error: unknown) => {
              log("[atomic] OpenCode recording binding failed", {
                sessionId,
                code: error instanceof AtomicError ? error.code : "unexpected_error",
              })
              if (!(error instanceof AtomicError) || error.retryable) forget()
              return undefined
            })
    const session: Session = {
      directory,
      recording: binding,
      seen: new Set(),
      tools: new Map(),
      edited: createAtomicEditedFiles(),
      queue: Promise.resolve(),
    }
    sessionRef = session
    sessions.set(sessionId, session)
    if (binding !== undefined) trackWorkspaceBinding(sessionId, binding)
    // A slow or failed lookup is not cached: the next hook for this session binds again.
    function forget() {
      if (sessions.get(sessionId) === session) sessions.delete(sessionId)
    }
    void directory.then((cwd) => {
      if (cwd === undefined) forget()
    })
    enqueue(session, "session-start", { source: "startup" })
    return session
  }

  function enqueue(
    session: Session,
    verb: AtomicHookVerb<"opencode">,
    payload: Readonly<Record<string, unknown>>,
    ids?: { readonly turnId: string; readonly toolCallId?: string },
  ) {
    if (session.recording === undefined) return
    const timestamp = new Date().toISOString()
    const files = verb === "stop" ? session.turn?.files : undefined
    let settleEnrich: Promise<void> | undefined
    const queued = (session.queue = session.queue.then(async () => {
      const bound = await session.recording
      if (bound === undefined) return
      if (files !== undefined && bound.explicitFiles) await files.flushPending()
      const recordFiles = files !== undefined && bound.explicitFiles ? files.manifest() : undefined
      const admitted = bound
        .enqueue({
          ...ids,
          agent: "opencode",
          verb,
          payload: {
            session_id: bound.session.sessionId,
            cwd: bound.session.cwd,
            timestamp,
            ...payload,
            ...(verb === "session-start" && bound.parentSessionId ? { parent_session_id: bound.parentSessionId } : {}),
            ...(recordFiles !== undefined ? { record_files: recordFiles } : {}),
          },
        })
        .catch((error: unknown) =>
          log("[atomic] OpenCode recording admission failed", {
            sessionId: bound.session.sessionId,
            code: error instanceof AtomicError ? error.code : "unexpected_error",
          }),
        )
      if (verb === "stop" && enrichEnabled && recording !== undefined) {
        // Enrichment reads the changes a stop recorded, so it is scheduled once the port acknowledged that stop.
        settleEnrich = admitted
          .then(() => atomicRecordingSettled(recording, bound.session, bound.session.timeoutMs))
          .then((settled) => {
            if (settled) enrichFor(bound.session.checkout).recorded(bound.session.sessionId)
          })
      }
      return admitted
    }))
    const admission = queued.then(() => settleEnrich)
    initializing.add(admission)
    void admission.then(
      () => initializing.delete(admission),
      (error: unknown) => {
        initializing.delete(admission)
        log("[atomic] OpenCode recording admission failed", { error: error instanceof Error ? error.name : "unknown" })
      },
    )
  }

  function closeTurnForStop(sessionId: string, session: Session, requireAssistant: boolean): boolean {
    const turn = session.turn
    if (turn === undefined) return false
    if (requireAssistant && turn.assistants.size === 0) return false
    const usageFields = turn.usage.stopFields()
    turn.usage.clear()
    enqueue(
      session,
      "stop",
      { turn_number: turn.number, model: turn.model, provider: turn.provider, ...usageFields },
      { turnId: turn.id },
    )
    session.turn = undefined
    if (!requireAssistant) syntheticStopSessions.add(sessionId)
    return true
  }

  const onPrompt: NonNullable<Hooks["chat.message"]> = async (input, output) => {
    if (recording === undefined) return
    const session = getSession(input.sessionID)
    if (session === undefined) return
    const texts = output.parts.flatMap((part) => (part.type === "text" ? [part.text] : []))
    const real = output.parts.filter(isRealUserTextPart).flatMap((part) => (part.type === "text" ? [part.text] : []))
    const delegated = takeWorkspaceBootstrap(input.sessionID, texts)
    const messageId = output.message.id
    // A no-reply injection starts no turn; synthetic and command turns still run tools that need an open turn.
    if (texts.some(hasInternalNoReplyMarker) || !messageId || session.seen.has(messageId)) return
    const prompt = delegated ?? (real.length > 0 ? real : texts.map(stripInternalInitiatorMarkers)).join("\n")
    syntheticStopSessions.delete(input.sessionID)
    session.seen.add(messageId)
    const model = output.message.model ?? input.model
    session.turn?.usage.clear()
    const turn: Turn = {
      id: messageId,
      number: session.seen.size,
      assistants: new Set(),
      files: createOpenCodeRecordingFiles(),
      usage: createAtomicUsageLedger(),
      model: model?.modelID ?? null,
      provider: model?.providerID ?? null,
    }
    session.turn = turn
    enqueue(
      session,
      "user-prompt",
      {
        model: turn.model,
        provider: turn.provider,
        prompt,
      },
      { turnId: turn.id },
    )
  }

  const beforeTool: NonNullable<Hooks["tool.execute.before"]> = async (input, output) => {
    await batches.before(input, output.args)
    const session = sessions.get(input.sessionID)
    const turn = session?.turn
    if (session === undefined || turn === undefined) return
    if (input.callID) session.tools.set(input.callID, turn.id)
    enqueue(
      session,
      "before-tool",
      {
        tool_name: input.tool,
        tool_call_id: input.callID,
        tool_input: output.args ?? {},
      },
      { turnId: turn.id, toolCallId: input.callID },
    )
    const bound = await session.recording
    if (bound?.explicitFiles) {
      await turn.files.before(runtime.ready.client, bound.session, {
        id: input.callID,
        tool: input.tool,
        args: output.args,
      })
    }
  }

  const afterTool: NonNullable<Hooks["tool.execute.after"]> = async (input, output) => {
    await batches.after(input, output)
    const session = context === undefined ? sessions.get(input.sessionID) : getSession(input.sessionID)
    if (session === undefined) return
    const turn = session.turn
    if (turn !== undefined) {
      enqueue(
        session,
        "after-tool",
        {
          tool_name: input.tool,
          tool_call_id: input.callID,
          tool_input: input.args ?? {},
          tool_output: typeof output.output === "string" ? output.output.slice(0, 8192) : "",
          title: output.title,
          status: "completed",
        },
        { turnId: session.tools.get(input.callID) ?? turn.id, toolCallId: input.callID },
      )
      const bound = await session.recording
      if (bound?.explicitFiles) {
        await turn.files.after(runtime.ready.client, bound.session, input.callID)
      }
    }
    if (context !== undefined) {
      const cwd = await session.directory
      if (cwd !== undefined) {
        session.edited.note({ repository: runtime.checkoutRoot, cwd, tool: input.tool, input: input.args })
      }
    }
  }

  function onEvent(event: NativeEvent) {
    switch (event.type) {
      case "session.created":
        // A sandbox child is attached durably after session.create and before its first prompt.
        if (!runtime.isSandbox && event.properties.info.directory === ctx.directory) {
          getSession(event.properties.info.id, event.properties.info.directory, event.properties.info.parentID)
          scheduleIntentProjection()
        }
        break
      case "session.deleted": {
        const id = event.properties.info.id
        deleted.add(id)
        const session = sessions.get(id)
        if (session !== undefined) {
          closeTurnForStop(id, session, false)
          enqueue(session, "session-end", { reason: "deleted" })
        }
        syntheticStopSessions.delete(id)
        if (session?.recording) {
          const settled = session.recording
            .then((binding) => binding?.settleDeletedTask?.())
            .catch((error: unknown) =>
              log("[atomic] Deleted child retained after settlement failure", { sessionId: id, error: String(error) }),
            )
          initializing.add(settled)
          void settled.finally(() => initializing.delete(settled))
        }
        sessions.delete(id)
        context?.forget(id)
        runtime.forgetSession(id)
        break
      }
      case "message.updated": {
        const { info } = event.properties
        const turn = sessions.get(info.sessionID)?.turn
        if (info.role === "assistant" && turn?.id === info.parentID) {
          turn.assistants.add(info.id)
          turn.usage.record(info.id, {
            input: info.tokens?.input,
            output: info.tokens?.output,
            reasoning: info.tokens?.reasoning,
            cacheRead: info.tokens?.cache?.read,
            cacheWrite: info.tokens?.cache?.write,
            costUsd: info.cost,
            finishReason: info.finish,
          })
        }
        break
      }
      case "message.part.updated": {
        const { part } = event.properties
        if (part.type !== "tool" || part.state.status !== "error") break
        void batches.failed(part.callID)
        const session = sessions.get(part.sessionID)
        const turn = session?.turn
        if (session === undefined || turn === undefined || !turn.assistants.has(part.messageID)) break
        turn.files.discard(part.callID)
        enqueue(
          session,
          "after-tool",
          {
            tool_name: part.tool,
            tool_call_id: part.callID,
            tool_input: part.state.input,
            status: "failed",
          },
          { turnId: turn.id, toolCallId: part.callID },
        )
        break
      }
      case "session.idle":
      case "session.status": {
        if (event.type === "session.status" && event.properties.status.type !== "idle") break
        if (event.type === "session.idle" && "synthetic" in event.properties && event.properties.synthetic === true)
          break
        const sessionId = event.properties.sessionID
        if (syntheticStopSessions.delete(sessionId)) break
        const session = sessions.get(sessionId)
        if (session === undefined) break
        closeTurnForStop(sessionId, session, true)
        scheduleIntentProjection()
        break
      }
      default:
        break
    }
  }

  let disposing: Promise<void> | undefined
  function dispose() {
    closed = true
    context?.dispose()
    disposing ??= (async () => {
      await Promise.allSettled(initializing)
      for (const id of sessions.keys()) closeWorkspaceRecording(id)
      await Promise.all([...enrichers.values()].map((scheduler) => scheduler.flush()))
      await runtime.disposeWorkspaceService?.()
      await runtime.backend.close({ timeoutMs: 5000 })
    })().catch((error: unknown) =>
      log("[atomic] OpenCode recording shutdown failed", {
        error: error instanceof Error ? error.name : "unknown",
      }),
    )
    return disposing
  }

  // Recovery packets follow the Atomic context policy, not the atomic-context transform hook.
  const compactionPacket = createAtomicCompactionReader(runtime, (id) => getSession(id)?.directory)

  async function rewind(sessionID: string) {
    const session = getSession(sessionID)
    // The finished turn must be recorded first, or the undo would miss it and it would land afterwards.
    const bound = await session?.recording
    if (bound !== undefined) await recording?.flush(bound.session, { timeoutMs: bound.session.timeoutMs })
    const directory = (await session?.directory) ?? ctx.directory
    return rewindAtomicSession(runtime, {
      sessionID,
      directory,
      teamIsolationEnabled: options.teamIsolationEnabled === true,
    })
  }

  async function review(sessionID: string, rawArgs?: string) {
    const session = getSession(sessionID)
    const directory = (await session?.directory) ?? ctx.directory
    return reviewAtomicSession(runtime, {
      sessionID,
      directory,
      teamIsolationEnabled: options.teamIsolationEnabled === true,
      rawArgs,
    })
  }

  return {
    onPrompt,
    beforeTool,
    afterTool,
    onEvent,
    contextTransform: context?.transform,
    compactionPacket,
    dispose,
    rewind,
    review,
    projectActiveWorks: () => intentProjection?.projectActiveWorks() ?? Promise.resolve(),
    directoryFor: async (sessionId: string) => getSession(sessionId)?.directory,
  }
}

export type OpenCodeAtomicHooks = ReturnType<typeof createOpenCodeAtomicHooks>
