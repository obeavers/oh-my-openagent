import {
  type AtomicRecordingPort,
  type AtomicRecordingEvent,
  type AtomicRecordingSession,
  type AtomicWorkspaceDescriptor,
} from "@oh-my-opencode/atomic-core"
import { createInternalAgentTextPart } from "../../shared"
import { log } from "../../shared/logger"
import type { ActiveAtomicRuntime } from "./runtime"

export type TaskSettlementOutcome = "completed" | "error" | "cancelled" | "interrupt" | "deleted"

type DrainReceipt =
  | { readonly kind: "drained"; readonly verbs: readonly string[] }
  | { readonly kind: "not_settled"; readonly reason: string }

type Lane = ReturnType<typeof createLane> & {
  prepareDrain(outcome?: TaskSettlementOutcome): Promise<void>
  settleTask(outcome: TaskSettlementOutcome): Promise<void>
  settleDeletedTask(): Promise<void>
}

const lanes = new Map<string, Lane>()
const pendingBindings = new Map<string, Promise<unknown>>()
const bootstrap = new Map<string, string>()

export function trackWorkspaceBinding(sessionId: string, binding: Promise<unknown>): void {
  pendingBindings.set(sessionId, binding)
  void binding.finally(() => {
    if (pendingBindings.get(sessionId) === binding) pendingBindings.delete(sessionId)
  })
}

export function registerWorkspaceBootstrap(sessionId: string, prompt: string) {
  bootstrap.set(sessionId, prompt)
}

export function takeWorkspaceBootstrap(sessionId: string, text: readonly string[]) {
  const prompt = bootstrap.get(sessionId)
  if (prompt === undefined || !text.includes(createInternalAgentTextPart(prompt).text)) return
  bootstrap.delete(sessionId)
  return prompt
}

function createLane(port: AtomicRecordingPort, session: AtomicRecordingSession, workspaceId: string) {
  return {
    workspaceId,
    session,
    enqueue: (event: AtomicRecordingEvent) => port.record(session, event),
    async drain({ timeoutMs }: { readonly timeoutMs: number }): Promise<DrainReceipt> {
      const end = performance.now() + timeoutMs
      let receipt = await port.flush(session, { timeoutMs })
      if (receipt.pending === 0 && !receipt.failure && !receipt.blocked && !receipt.ended && !receipt.turnOpen) {
        await port.record(session, {
          agent: "opencode",
          verb: "session-end",
          payload: {
            session_id: session.sessionId,
            cwd: session.cwd,
            timestamp: new Date().toISOString(),
            reason: "workspace-settled",
          },
        })
        receipt = await port.flush(session, { timeoutMs: Math.max(0, Math.floor(end - performance.now())) })
      }
      if (receipt.pending) return { kind: "not_settled", reason: "recorder_timeout" }
      if (receipt.failure || receipt.blocked || receipt.correlation !== "complete")
        return { kind: "not_settled", reason: "recorder_failed" }
      if (
        receipt.turnOpen ||
        !receipt.ackedVerbs.includes("session-start") ||
        !receipt.ackedVerbs.includes("session-end")
      )
        return { kind: "not_settled", reason: "in_flight_turn" }
      return { kind: "drained", verbs: receipt.ackedVerbs }
    },
  }
}

export function bindWorkspaceRecording(
  runtime: ActiveAtomicRuntime,
  session: AtomicRecordingSession,
  workspace: AtomicWorkspaceDescriptor,
  hooks?: {
    readonly forceCloseTurn?: (outcome?: TaskSettlementOutcome) => Promise<void>
    readonly flushQueue?: () => Promise<void>
  },
) {
  const existing = lanes.get(session.sessionId)
  if (existing !== undefined) return existing.workspaceId === workspace.workspace_id ? existing : undefined
  const port = runtime.backend.recording
  if (!port) return undefined
  const recorder = createLane(
    port,
    { ...session, checkout: workspace.sandbox_dir, lifecycleRunId: workspace.lifecycle_run_id },
    workspace.workspace_id,
  )
  const prepareDrain = async (outcome?: TaskSettlementOutcome) => {
    await hooks?.forceCloseTurn?.(outcome)
    await hooks?.flushQueue?.()
  }
  let settled = false
  let settling: Promise<void> | undefined
  const settleTask = (outcome: TaskSettlementOutcome): Promise<void> => {
    if (settled || !/:task:[0-9a-f-]{36}$/.test(workspace.session_id)) return Promise.resolve()
    settling ??= (async () => {
      try {
        await prepareDrain(outcome)
        const service = await runtime.workspaceService()
        await service.stop(
          workspace.workspace_id,
          async () => {
            if ((await recorder.drain({ timeoutMs: session.timeoutMs })).kind !== "drained")
              throw new Error(`Atomic task recorder did not drain on task ${outcome}.`)
          },
          session.sessionId,
        )
        lanes.delete(session.sessionId)
        settled = true
        if (outcome !== "completed") return
        if (workspace.run_id) await service.integrate(workspace.workspace_id)
        else if (runtime.settings.isolation.promotion === "on_success") {
          const audit = runtime.settings.isolation.audit
          const promoted =
            audit !== undefined
              ? await service.promote(workspace.workspace_id, audit)
              : await service.promote(workspace.workspace_id)
          if (promoted.kind === "promoted") {
            try {
              const cleaned = await service.cleanup(workspace.workspace_id)
              if (cleaned.kind === "retained") {
                log("[atomic] Post-promote task workspace retained", {
                  sessionId: session.sessionId,
                  workspaceId: workspace.workspace_id,
                  reason: cleaned.reason,
                })
              }
            } catch (error) {
              log("[atomic] Post-promote task workspace cleanup failed", {
                sessionId: session.sessionId,
                workspaceId: workspace.workspace_id,
                error: error instanceof Error ? error.message : String(error),
              })
            }
          } else if (promoted.kind === "audit_blocked") {
            log("[atomic] Post-task promotion blocked by review audit", {
              sessionId: session.sessionId,
              workspaceId: workspace.workspace_id,
              blockOn: promoted.auditSummary.blockOn,
              blockingFindings: promoted.auditSummary.blockingFindings.length,
              riskRating: promoted.auditSummary.riskRating,
            })
          }
        }
      } finally {
        if (!settled) settling = undefined
      }
    })()
    return settling
  }
  const lane: Lane = {
    ...recorder,
    prepareDrain,
    settleTask,
    settleDeletedTask: () => settleTask("deleted"),
  }
  lanes.set(session.sessionId, lane)
  return lane
}

export async function settleTaskWorkspace(sessionId: string, outcome: TaskSettlementOutcome): Promise<void> {
  const pending = pendingBindings.get(sessionId)
  if (pending !== undefined) {
    await pending.catch(() => undefined)
  }
  const lane = lanes.get(sessionId)
  if (lane === undefined) return
  try {
    await lane.settleTask(outcome)
  } catch (error) {
    log("[atomic] Task workspace settlement failed; retained for inspection", {
      sessionId,
      outcome,
      error: error instanceof Error ? error.message : String(error),
    })
  }
}

export async function drainSession(sessionId: string, options: { readonly timeoutMs: number }): Promise<DrainReceipt> {
  const pending = pendingBindings.get(sessionId)
  if (pending !== undefined) {
    await pending.catch(() => undefined)
  }
  const lane = lanes.get(sessionId)
  if (lane === undefined) return { kind: "not_settled", reason: "missing_recorder" }
  await lane.prepareDrain()
  return lane.drain(options)
}

export function closeWorkspaceRecording(sessionId: string) {
  bootstrap.delete(sessionId)
  pendingBindings.delete(sessionId)
  lanes.delete(sessionId)
}
