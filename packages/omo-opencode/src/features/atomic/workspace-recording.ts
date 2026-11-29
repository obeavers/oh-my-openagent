import {
  createAtomicRecordingCoordinator,
  type AtomicRecordingEvent,
  type AtomicRecordingSession,
  type AtomicWorkspaceDescriptor,
} from "@oh-my-opencode/atomic-core"
import { log } from "../../shared/logger"
import { createInternalAgentTextPart } from "../../shared"
import type { ActiveAtomicRuntime } from "./runtime"
import { persistAtomicRecording } from "./session-state"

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
) {
  const verbs: AtomicRecordingEvent["verb"][] = []
  let draining: Promise<DrainReceipt> | undefined
  let turnOpen = false
  let ended = false
  const coordinator = createAtomicRecordingCoordinator({
    client: {
      async dispatchHook(call) {
        const result = await runtime.ready.client.dispatchHook(call)
        verbs.push(call.verb)
        return result
      },
    },
    acquireLock: async (request) => (await runtime.workspaceService()).acquireRecordingLock(request),
    invalidateContext: runtime.context.invalidate,
    warn: ({ error }) =>
      log("[atomic] sandbox recording failed", {
        workspaceId: workspace.workspace_id,
        error: error instanceof Error ? error.name : "unknown",
      }),
  })
  coordinator.open(session)
  return {
    workspaceId: workspace.workspace_id,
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
      draining ??= coordinator.drain(timeoutMs).then(async (pending) => {
        await persistAtomicRecording(pending)
        if (pending.length > 0) return { kind: "not_settled", reason: "recorder_timeout" }
        if (coordinator.failure(session.repository) || coordinator.correlation(session) !== "complete") {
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

export function bindWorkspaceRecording(
  runtime: ActiveAtomicRuntime,
  session: AtomicRecordingSession,
  workspace: AtomicWorkspaceDescriptor,
) {
  const existing = lanes.get(session.sessionId)
  if (existing !== undefined) return existing.workspaceId === workspace.workspace_id ? existing : undefined
  const lane = createLane(runtime, session, workspace)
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
