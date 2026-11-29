import { randomUUID } from "node:crypto"
import { AtomicError } from "@oh-my-opencode/atomic-core"
import type { TeamModeConfig } from "../../config/schema/team-mode"
import { lookupTeamSession } from "../team-mode/team-session-registry"
import { loadRuntimeState } from "../team-mode/team-state-store/store"
import type { PluginContext } from "../../plugin/types"
import { getAgentConfigKey } from "../../shared/agent-display-names"
import { getAgentToolRestrictions } from "../../shared/agent-tool-restrictions"
import { log } from "../../shared/logger"
import type { ActiveAtomicRuntime } from "./runtime"
import { registerWorkspaceBootstrap } from "./workspace-recording"

export function createAtomicTaskAdmission(runtime: ActiveAtomicRuntime, ctx: PluginContext, team?: TeamModeConfig) {
  return async (request: { cwd: string; parent: string; agent: string; isolated?: boolean }) => {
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
    const workItem = (await runtime.sessionOperations(request.parent)).assignedIntent()
    if (!workItem)
      throw new AtomicError("invalid_input", {
        operation: "task workspace",
        message: "Start an Atomic intent before launching a writing child.",
        sideEffectsPossible: false,
      })
    const service = await runtime.workspaceService()
    const participant = team?.enabled && lookupTeamSession(request.parent)
    const run =
      team && participant && participant.role === "lead"
        ? await loadRuntimeState(participant.teamRunId, team)
        : undefined
    const { cwd, descriptor } = await service.prepare({
      cwd: request.cwd,
      ...(run?.atomic_run_view && { runId: run.teamRunId }),
      workItem,
      sessionId: `${request.parent}:task:${randomUUID()}`,
      recorderSessionId: request.parent,
      executor: "opencode",
      leaseSeconds: runtime.leaseSeconds,
    })
    return {
      kind: "workspace" as const,
      cwd,
      async attach(sessionId: string, prompt: string) {
        await service.setChild(descriptor.workspace_id, {
          kind: "host-session",
          socket: ctx.serverUrl?.origin ?? "opencode",
          session_path: sessionId,
        })
        registerWorkspaceBootstrap(sessionId, prompt)
      },
    }
  }
}
