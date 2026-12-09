import { randomUUID } from "node:crypto"
import { AtomicError, configuredSandboxHandoff } from "@oh-my-opencode/atomic-core"
import type { PluginContext } from "../../plugin/types"
import { getAgentConfigKey } from "../../shared/agent-display-names"
import { getAgentToolRestrictions } from "../../shared/agent-tool-restrictions"
import { log } from "../../shared/logger"
import type { ActiveAtomicRuntime } from "./runtime"
import { closeWorkspaceRecording, registerWorkspaceBootstrap } from "./workspace-recording"

function taskKickoffTitle(title: string | undefined, agentKey: string): string {
  const trimmed = title?.trim()
  return trimmed && trimmed.length > 0 ? trimmed : `Ad-hoc ${agentKey} task`
}

export function createAtomicTaskAdmission(runtime: ActiveAtomicRuntime, ctx: PluginContext) {
  return async (request: { cwd: string; parent: string; agent: string; isolated?: boolean; title?: string }) => {
    const key = getAgentConfigKey(request.agent)
    const permissions = getAgentToolRestrictions(key)
    if (key === "multimodal-looker" || (permissions.write === false && permissions.edit === false))
      return { kind: "read-only" as const }
    if (request.isolated === false) {
      log("[atomic] Task isolation explicitly disabled; attribution in the shared checkout is approximate.", {
        parent: request.parent,
      })
      return
    }
    if (!runtime.settings.isolation.subagents && !request.isolated) return
    if ((await runtime.recordingOwner(ctx.client, request.cwd)) !== "omo")
      throw new AtomicError("recording_owner_conflict", { operation: "task workspace", sideEffectsPossible: false })
    let workItem = (await runtime.sessionOperations(request.parent)).assignedIntent()
    if (!workItem && runtime.settings.isolation.intent_policy === "auto_kickoff" && runtime.kickoffIntent) {
      workItem = await runtime
        .kickoffIntent(request.parent, taskKickoffTitle(request.title, key), request.cwd, ctx.client)
        .catch((error: unknown) => {
          log("[atomic] Task workspace auto-kickoff intent failed", {
            parent: request.parent,
            agent: key,
            code: error instanceof AtomicError ? error.code : "unexpected_error",
          })
          return undefined
        })
    }
    if (!workItem)
      throw new AtomicError("invalid_input", {
        operation: "task workspace",
        message: "Start an Atomic intent before launching a writing child.",
        sideEffectsPossible: false,
      })
    const intents = await runtime.ready.client
      .intentList({ cwd: request.cwd, signal: AbortSignal.timeout(runtime.settings.isolation.timeout_ms) })
      .catch((error: unknown) => {
        log("[atomic] Task workspace intent verification failed", {
          parent: request.parent,
          workItem,
          code: error instanceof AtomicError ? error.code : "unexpected_error",
        })
        return undefined
      })
    if (!intents?.some((intent) => intent.id === workItem && intent.status === "in_progress"))
      throw new AtomicError("invalid_input", {
        operation: "task workspace",
        message: "Start the assigned Atomic intent before launching a writing child.",
        sideEffectsPossible: false,
      })
    const service = await runtime.workspaceService()
    // Ad-hoc :task: delegations stay standalone so they never inflate a team run's fixed expectedChildren.
    const { cwd, descriptor } = await service.prepare({
      cwd: request.cwd,
      workItem,
      sessionId: `${request.parent}:task:${randomUUID()}`,
      recorderSessionId: request.parent,
      executor: "opencode",
      leaseSeconds: runtime.leaseSeconds,
      handoff: configuredSandboxHandoff(runtime.settings?.isolation),
    })
    const workspaceId = descriptor.workspace_id
    let child: string | undefined
    return {
      kind: "workspace" as const,
      workspaceId,
      cwd,
      async attach(sessionId: string, prompt: string) {
        await service.setChild(workspaceId, {
          kind: "host-session",
          socket: ctx.serverUrl?.origin ?? "opencode",
          session_path: sessionId,
        })
        child = sessionId
        registerWorkspaceBootstrap(sessionId, prompt)
      },
      /** Ends a workspace whose child never ran: a failed launch, a pre-start cancel, or a superseded retry. */
      async discard() {
        if (child !== undefined) closeWorkspaceRecording(child)
        try {
          await service.stop(workspaceId, async () => {})
          const result = await service.cleanup(workspaceId)
          if (result.kind === "retained")
            log("[atomic] Discarded task workspace retained", { workspaceId, reason: result.reason })
        } catch (error) {
          log("[atomic] Task workspace discard failed", {
            workspaceId,
            code: error instanceof AtomicError ? error.code : "unexpected_error",
          })
        }
      },
    }
  }
}
