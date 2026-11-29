import {
  createAtomicRecordingCoordinator,
  type AtomicRecordingEvent,
  type AtomicRecordingSession,
  type AtomicWorkspaceDescriptor,
} from "@oh-my-opencode/atomic-core"
import { log } from "../../shared/logger"
import { createInternalAgentTextPart } from "../../shared"
import type { ActiveAtomicRuntime } from "./runtime"
import { acquireOpenCodeAtomicRecordingLock } from "./recording-lock"

type DrainReceipt =
  | { readonly kind: "drained"; readonly verbs: readonly AtomicRecordingEvent["verb"][] }
  | { readonly kind: "not_settled"; readonly reason: string }

const lanes = new Map<string, ReturnType<typeof createLane>>()
const bootstrap = new Map<string, string>()

export function registerWorkspaceBootstrap(sessionId: string, prompt: string) {
  bootstrap.set(sessionId, prompt)
}

export function takeWorkspaceBootstrap(sessionId: string, text: readonly string[]) {
  const prompt = bootstrap.get(sessionId)
  if (prompt === undefined || !text.includes(createInternalAgentTextPart(prompt).text)) return
  bootstrap.delete(sessionId)
  return prompt
}

function createLane(
  runtime: ActiveAtomicRuntime,
  session: AtomicRecordingSession,
  workspace: AtomicWorkspaceDescriptor,
  journal: Awaited<ReturnType<ActiveAtomicRuntime["recordingJournal"]>>,
) {
  const verbs: AtomicRecordingEvent["verb"][] = []
  let draining: Promise<DrainReceipt> | undefined
  let turnOpen = false
  let ended = false
  const coordinator = createAtomicRecordingCoordinator({
    journal,
    client: {
      agentStatus: runtime.ready.client.agentStatus,
      async dispatchHook(call) {
        const result = await runtime.ready.client.dispatchHook(call)
        verbs.push(call.verb)
        return result
      },
    },
    acquireLock: async (request) => {
      const start = performance.now()
      const release = await acquireOpenCodeAtomicRecordingLock(request)
      try {
        const lock = await (
          await runtime.workspaceService()
        ).acquireRecordingLock({
          ...request,
          timeoutMs: Math.max(0, request.timeoutMs - (performance.now() - start)),
        })
        return () => {
          lock()
          release()
        }
      } catch (error) {
        release()
        throw error
      }
    },
    invalidateContext: runtime.context.invalidate,
    warn: ({ error }) =>
      log("[atomic] sandbox recording failed", {
        workspaceId: workspace.workspace_id,
        error: error instanceof Error ? error.name : "unknown",
      }),
  })
  coordinator.restore(session.repository, session.checkout)
  coordinator.open(session)
  runtime.recordingHealth(session.sessionId, () => coordinator.isHealthy(session))
  return {
    workspaceId: workspace.workspace_id,
    async settleDeletedTask() {
      if (!/:task:[0-9a-f-]{36}$/.test(workspace.session_id)) return
      const service = await runtime.workspaceService()
      await service.stop(
        workspace.workspace_id,
        async () => {
          if (
            !(await coordinator.flush(session)) ||
            (await this.drain({ timeoutMs: session.timeoutMs })).kind !== "drained"
          )
            throw new Error("Atomic task recorder did not drain on session deletion.")
        },
        session.sessionId,
      )
      lanes.delete(session.sessionId)
    },
    enqueue(event: AtomicRecordingEvent) {
      const admitted = coordinator.enqueue(session, event)
      if (admitted !== "queued") return
      if (event.verb === "user-prompt") turnOpen = true
      if (event.verb === "stop") turnOpen = false
      if (event.verb === "session-end") ended = true
    },
    drain({ timeoutMs }: { readonly timeoutMs: number }): Promise<DrainReceipt> {
      if (draining === undefined && !turnOpen && !ended) {
        coordinator.enqueue(session, {
          agent: "opencode",
          verb: "session-end",
          payload: {
            session_id: session.sessionId,
            cwd: session.cwd,
            timestamp: new Date().toISOString(),
            reason: "workspace-settled",
          },
        })
      }
      draining ??= coordinator.drain(timeoutMs).then((pending) => {
        if (pending.length > 0) return { kind: "not_settled", reason: "recorder_timeout" }
        if (
          coordinator.failure(session.repository, session.sessionId) ||
          coordinator.correlation(session) !== "complete"
        ) {
          return { kind: "not_settled", reason: "recorder_failed" }
        }
        if (turnOpen || !verbs.includes("session-start") || !verbs.includes("session-end")) {
          return { kind: "not_settled", reason: "in_flight_turn" }
        }
        return { kind: "drained", verbs: [...verbs] }
      })
      return draining
    },
  }
}

export async function bindWorkspaceRecording(
  runtime: ActiveAtomicRuntime,
  session: AtomicRecordingSession,
  workspace: AtomicWorkspaceDescriptor,
) {
  const existing = lanes.get(session.sessionId)
  if (existing !== undefined) return existing.workspaceId === workspace.workspace_id ? existing : undefined
  const journal = await runtime.recordingJournal()
  const raced = lanes.get(session.sessionId)
  if (raced !== undefined) return raced.workspaceId === workspace.workspace_id ? raced : undefined
  const lane = createLane(runtime, { ...session, checkout: workspace.sandbox_dir }, workspace, journal)
  lanes.set(session.sessionId, lane)
  return lane
}

export function drainSession(sessionId: string, options: { readonly timeoutMs: number }): Promise<DrainReceipt> {
  return lanes.get(sessionId)?.drain(options) ?? Promise.resolve({ kind: "not_settled", reason: "missing_recorder" })
}

export async function closeWorkspaceRecording(sessionId: string) {
  bootstrap.delete(sessionId)
  const lane = lanes.get(sessionId)
  if (lane === undefined) return
  await lane.drain({ timeoutMs: 5000 })
  lanes.delete(sessionId)
}
