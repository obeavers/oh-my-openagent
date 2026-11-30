import { join } from "node:path"
import { AtomicError } from "@oh-my-opencode/atomic-core"
import { tool, type ToolDefinition } from "@opencode-ai/plugin"
import { withLock } from "@oh-my-opencode/team-core/team-state-store/locks"
import type { TeamModeConfig } from "../../config/schema/team-mode"
import type { BackgroundManager } from "../background-agent/manager"
import { leadOwnsWorkspace, type TeamAtomicWorkspaces } from "../team-mode/team-runtime/atomic-member-workspace"
import { getRuntimeStateDir, resolveBaseDir } from "../team-mode/team-registry/paths"
import { listActiveTeams, loadRuntimeState } from "../team-mode/team-state-store/store"
import type { ActiveAtomicRuntime } from "./runtime"

const workspaceIdPattern = /^atomic-[0-9a-f]{32}$/

export function createAtomicWorkspaceTool(options: {
  readonly runtime: ActiveAtomicRuntime
  readonly atomic: TeamAtomicWorkspaces
  readonly config?: TeamModeConfig
  readonly background: BackgroundManager
}): ToolDefinition {
  const { runtime, atomic, config, background } = options
  return tool({
    description: "Inspect, explicitly promote, or conservatively clean an owned Atomic team workspace.",
    args: {
      operation: tool.schema.enum(["inspect", "promote", "cleanup"]),
      workspace_id: tool.schema.string().regex(workspaceIdPattern),
    },
    async execute({ operation, workspace_id: id }, ctx) {
      try {
        if (typeof id !== "string" || !workspaceIdPattern.test(id)) {
          throw new AtomicError("invalid_input", { operation, sideEffectsPossible: false })
        }
        const scope = await runtime.scope(ctx.directory, ctx.abort)
        const service = await atomic.service()
        const workspace = await service.load(id)
        if (operation === "inspect")
          return JSON.stringify({
            ...workspace,
            ...(workspace.run_id && leadOwnsWorkspace(workspace, ctx.sessionID) && runtime.backend.inspectRunChild
              ? { mergeQueue: await runtime.backend.inspectRunChild(id) }
              : {}),
          })
        if (scope.workspace || !leadOwnsWorkspace(workspace, ctx.sessionID)) {
          throw new AtomicError("unauthorized", {
            operation,
            sideEffectsPossible: false,
            message: "Only the workspace's lead session can mutate it from canonical.",
          })
        }
        await ctx.ask({
          permission: "atomic_workspace",
          patterns: [scope.repository],
          always: [],
          metadata: { operation },
        })
        const child = workspace.owner.child
        const apply = async () => {
          const task =
            child?.kind === "host-session"
              ? background
                  .getTasksByParentSession(ctx.sessionID)
                  .find((entry) => entry.sessionId === child.session_path)
              : undefined
          await atomic.stop(id, { taskId: task?.id, cancelTask: background.cancelTask.bind(background) })
          return operation === "promote" ? service.promote(id) : service.cleanup(id)
        }
        if (config?.enabled === true) {
          const teams = await listActiveTeams(config)
          for (const team of teams) {
            if (team.leadSessionId !== ctx.sessionID) continue
            const state = await loadRuntimeState(team.teamRunId, config)
            if (!state.members.some((member) => member.atomic_workspace?.workspace_id === id)) continue
            const path = join(getRuntimeStateDir(resolveBaseDir(config), team.teamRunId), "state.lock")
            const result = await withLock(path, apply, { ownerTag: "atomic-workspace-tool" })
            return JSON.stringify(result)
          }
        }
        return JSON.stringify(await apply())
      } catch (error) {
        if (error instanceof AtomicError) {
          return JSON.stringify({
            error: { code: error.code, message: error.message, recovery: error.recovery, diagnostic: error.diagnostic },
          })
        }
        if (error instanceof Error && "code" in error && error.code === "ENOENT") {
          return JSON.stringify({ error: { code: "ownership_mismatch", message: "No owned workspace with that id." } })
        }
        throw error
      }
    },
  })
}
