import {
  AtomicError,
  createAtomicEditedFiles,
  createAtomicRecordingCoordinator,
  type AtomicEditedFiles,
  type AtomicHookVerb,
  type AtomicRecordingEvent,
  type AtomicRecordingSession,
} from "@oh-my-opencode/atomic-core"
import type { Hooks } from "@opencode-ai/plugin"
import type { PluginContext } from "../../plugin/types"
import { isRealUserTextPart } from "../../shared"
import { log } from "../../shared/logger"
import { createOpenCodeBatchTransactions } from "./batch-transaction"
import { createAtomicContextTransform } from "./context-transform"
import { rewindAtomicSession } from "./operation-call"
import { acquireOpenCodeAtomicRecordingLock } from "./recording-lock"
import type { ActiveAtomicRuntime } from "./runtime"
import { bindWorkspaceRecording, closeWorkspaceRecording, takeWorkspaceBootstrap } from "./workspace-recording"

type NativeEvent = Parameters<NonNullable<Hooks["event"]>>[0]["event"]
type Turn = {
  readonly id: string
  readonly model: string | null
  readonly provider: string | null
  readonly number: number
  readonly assistants: Set<string>
}
type Session = {
  readonly directory: Promise<string | undefined>
  readonly recording?: Promise<
    | {
        readonly session: AtomicRecordingSession
        readonly enqueue: (event: AtomicRecordingEvent) => void
      }
    | undefined
  >
  readonly seen: Set<string>
  readonly tools: Map<string, string>
  readonly edited: AtomicEditedFiles
  turn?: Turn
}

export function createOpenCodeAtomicHooks(options: {
  readonly runtime: ActiveAtomicRuntime
  readonly ctx: PluginContext
  readonly contextEnabled: boolean
  readonly recordingEnabled: boolean
  readonly teamIsolationEnabled?: boolean
}) {
  const { runtime, ctx } = options
  const sessions = new Map<string, Session>()
  const deleted = new Set<string>()
  const initializing = new Set<Promise<unknown>>()
  let closed = false
  const recording =
    options.recordingEnabled && runtime.ready.capabilities.recording && runtime.ready.identity === "present"
      ? runtime
          .recordingJournal()
          .then((journal) => {
            const coordinator = createAtomicRecordingCoordinator({
              journal,
              client: runtime.ready.client,
              acquireLock: async (request) => {
                const start = performance.now()
                const releaseLegacy = await acquireOpenCodeAtomicRecordingLock(request)
                if (!options.teamIsolationEnabled || !runtime.workspaceActive) return releaseLegacy
                try {
                  const releaseWorkspace = await (
                    await runtime.workspaceService()
                  ).acquireRecordingLock({
                    ...request,
                    timeoutMs: Math.max(0, request.timeoutMs - (performance.now() - start)),
                  })
                  return () => {
                    releaseWorkspace()
                    releaseLegacy()
                  }
                } catch (error) {
                  releaseLegacy()
                  throw error
                }
              },
              invalidateContext: runtime.context.invalidate,
              warn: ({ session, error }) =>
                log("[atomic] OpenCode recording failed", {
                  sessionId: session.sessionId,
                  code: error instanceof AtomicError ? error.code : "unexpected_error",
                }),
            })
            runtime.recordingHealth(runtime.checkoutRoot, (sessionId, cwd) =>
              coordinator.isHealthy({
                repository: runtime.ready.repositoryRoot,
                agent: "opencode",
                sessionId,
                cwd,
              }),
            )
            return coordinator
          })
          .catch((error: unknown) => {
            log("[atomic] OpenCode recording journal unavailable", { error: String(error) })
            return undefined
          })
      : undefined
  const context =
    options.contextEnabled && runtime.settings.context.enabled
      ? createAtomicContextTransform(runtime, {
          directoryFor: async (sessionId) => getSession(sessionId)?.directory,
          filesFor: (sessionId) => sessions.get(sessionId)?.edited.list() ?? [],
        })
      : undefined

  const batches = createOpenCodeBatchTransactions(runtime, async (sessionId) => getSession(sessionId)?.directory)

  function getSession(
    sessionId: string,
    observedDirectory = runtime.isSandbox ? ctx.directory : undefined,
  ): Session | undefined {
    if (closed || deleted.has(sessionId)) return undefined
    const existing = sessions.get(sessionId)
    if (existing !== undefined) return existing
    const directory =
      observedDirectory === undefined
        ? ctx.client.session
            .get({ path: { id: sessionId }, signal: AbortSignal.timeout(1000) })
            .then((response) => response.data?.directory)
            .catch(() => undefined)
        : Promise.resolve(observedDirectory)
    const binding =
      recording === undefined
        ? undefined
        : directory
            .then(async (cwd) => {
              if (cwd === undefined) return undefined
              const coordinator = await recording
              if (coordinator === undefined) return undefined
              const scope = await runtime.scope(cwd, AbortSignal.timeout(2000))
              const owner = await runtime.recordingOwner(ctx.client, cwd)
              if (owner === "conflict" || owner === "unavailable")
                log("[atomic] OpenCode recording unavailable", {
                  sessionId,
                  code: owner === "conflict" ? "recording_owner_conflict" : "recording_owner_unknown",
                })
              if (owner !== "omo") return undefined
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
              if (scope.workspace !== undefined) {
                const child = scope.workspace.owner.child
                if (child?.kind !== "host-session" || child.session_path !== sessionId) {
                  log("[atomic] Sandbox recorder has no matching child ownership", {
                    sessionId,
                    workspaceId: scope.workspace.workspace_id,
                  })
                  return undefined
                }
                const lane = await bindWorkspaceRecording(runtime, session, scope.workspace)
                log("[atomic] Sandbox recording binding", {
                  sessionId,
                  workspaceId: scope.workspace.workspace_id,
                  bound: lane !== undefined,
                })
                return lane === undefined ? undefined : { session, enqueue: lane.enqueue }
              }
              coordinator.restore(repository, session.checkout)
              return coordinator.open(session)
                ? {
                    session,
                    enqueue: (event: AtomicRecordingEvent) => {
                      coordinator.enqueue(session, event)
                    },
                  }
                : undefined
            })
            .catch((error: unknown) => {
              log("[atomic] OpenCode recording binding failed", {
                sessionId,
                code: error instanceof AtomicError ? error.code : "unexpected_error",
              })
              return undefined
            })
    const session: Session = {
      directory,
      recording: binding,
      seen: new Set(),
      tools: new Map(),
      edited: createAtomicEditedFiles(),
    }
    sessions.set(sessionId, session)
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
    const admission = session.recording.then((bound) => {
      if (bound === undefined) return
      bound.enqueue({
        ...ids,
        agent: "opencode",
        verb,
        payload: { session_id: bound.session.sessionId, cwd: bound.session.cwd, timestamp, ...payload },
      })
    })
    initializing.add(admission)
    void admission.then(
      () => initializing.delete(admission),
      (error: unknown) => {
        initializing.delete(admission)
        log("[atomic] OpenCode recording admission failed", { error: error instanceof Error ? error.name : "unknown" })
      },
    )
  }

  const onPrompt: NonNullable<Hooks["chat.message"]> = async (input, output) => {
    if (recording === undefined) return
    const session = getSession(input.sessionID)
    if (session === undefined) return
    const real = output.parts.filter(isRealUserTextPart)
    const delegated = takeWorkspaceBootstrap(
      input.sessionID,
      output.parts.flatMap((part) => (part.type === "text" ? [part.text] : [])),
    )
    const messageId = output.message.id
    if ((real.length === 0 && delegated === undefined) || !messageId || session.seen.has(messageId)) return
    session.seen.add(messageId)
    const model = output.message.model ?? input.model
    const turn: Turn = {
      id: messageId,
      number: session.seen.size,
      assistants: new Set(),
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
        prompt: delegated ?? real.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n"),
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
          tool_output: output.output.slice(0, 8192),
          title: output.title,
          status: "completed",
        },
        { turnId: session.tools.get(input.callID) ?? turn.id, toolCallId: input.callID },
      )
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
          getSession(event.properties.info.id, event.properties.info.directory)
        }
        break
      case "session.deleted": {
        const id = event.properties.info.id
        deleted.add(id)
        const session = sessions.get(id)
        if (session !== undefined) enqueue(session, "session-end", { reason: "deleted" })
        sessions.delete(id)
        context?.forget(id)
        runtime.forgetSession(id)
        break
      }
      case "message.updated": {
        const { info } = event.properties
        const turn = sessions.get(info.sessionID)?.turn
        if (info.role === "assistant" && turn?.id === info.parentID) turn.assistants.add(info.id)
        break
      }
      case "message.part.updated": {
        const { part } = event.properties
        if (part.type !== "tool" || part.state.status !== "error") break
        void batches.failed(part.callID)
        const session = sessions.get(part.sessionID)
        const turn = session?.turn
        if (session === undefined || turn === undefined || !turn.assistants.has(part.messageID)) break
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
        const session = sessions.get(event.properties.sessionID)
        const turn = session?.turn
        if (session === undefined || turn === undefined || turn.assistants.size === 0) break
        session.turn = undefined
        enqueue(
          session,
          "stop",
          { turn_number: turn.number, model: turn.model, provider: turn.provider },
          { turnId: turn.id },
        )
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
    const deadline = performance.now() + 5000
    disposing ??= Promise.allSettled(initializing)
      .then(() =>
        Promise.all([
          recording?.then((coordinator) => coordinator?.drain(Math.max(0, deadline - performance.now()))),
          ...[...sessions.keys()].map(closeWorkspaceRecording),
        ]),
      )
      .then(() => undefined)
      .catch((error: unknown) =>
        log("[atomic] OpenCode recording shutdown failed", {
          error: error instanceof Error ? error.name : "unknown",
        }),
      )
    return disposing
  }

  async function rewind(sessionID: string) {
    const session = getSession(sessionID)
    // The finished turn must be recorded first, or the undo would miss it and it would land afterwards.
    const bound = await session?.recording
    if (bound !== undefined) await (await recording)?.flush(bound.session)
    const directory = (await session?.directory) ?? ctx.directory
    return rewindAtomicSession(runtime, {
      sessionID,
      directory,
      teamIsolationEnabled: options.teamIsolationEnabled === true,
    })
  }

  return { onPrompt, beforeTool, afterTool, onEvent, contextTransform: context?.transform, dispose, rewind }
}

export type OpenCodeAtomicHooks = ReturnType<typeof createOpenCodeAtomicHooks>
