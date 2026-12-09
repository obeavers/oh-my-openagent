import { AtomicError } from "@oh-my-opencode/atomic-core"
import { tool, type ToolDefinition } from "@opencode-ai/plugin"
import type { TeamModeConfig } from "../../config/schema/team-mode"
import type { BackgroundManager } from "../background-agent/manager"
import { leadOwnsWorkspace, type TeamAtomicWorkspaces } from "../team-mode/team-runtime/atomic-member-workspace"
import type { ActiveAtomicRuntime } from "./runtime"
import {
  executeFinishRun,
  executeRemediateWorkspace,
  runIdPattern,
  runWithTeamLock,
  workspaceIdPattern,
} from "./workspace-run-operations"

export function createAtomicWorkspaceTool(options: {
  readonly runtime: ActiveAtomicRuntime
  readonly atomic: TeamAtomicWorkspaces
  readonly config?: TeamModeConfig
  readonly background: BackgroundManager
}): ToolDefinition {
  const { runtime, atomic, config, background } = options
  return tool({
    description:
      "List, inspect, promote, clean up, finalize a run view (finish_run), or open a remediation workspace (remediate) for owned Atomic workspaces.",
    args: {
      operation: tool.schema.enum(["list", "inspect", "promote", "cleanup", "finish_run", "remediate"]),
      workspace_id: tool.schema.string().regex(workspaceIdPattern).optional(),
      run_id: tool.schema.string().regex(runIdPattern).optional(),
      workspace_ids: tool.schema.array(tool.schema.string().regex(workspaceIdPattern)).optional(),
      remediates: tool.schema.string().regex(workspaceIdPattern).optional(),
    },
    async execute({ operation, workspace_id: id, run_id: runId, workspace_ids: workspaceIds, remediates }, ctx) {
      try {
        const scope = await runtime.scope(ctx.directory, ctx.abort)
        const service = await atomic.service()

        if (operation === "list") {
          if (runId !== undefined && !runIdPattern.test(runId)) {
            throw new AtomicError("invalid_input", {
              operation: "list",
              sideEffectsPossible: false,
              message: "list run_id must be a valid Atomic run identifier.",
            })
          }
          const owned = await atomic.list(ctx.sessionID)
          const workspaces = runId === undefined ? owned : owned.filter((entry) => entry.run_id === runId)
          return JSON.stringify({ workspaces })
        }

        if (operation === "finish_run") {
          return await executeFinishRun({ runId, workspaceIds, runtime, scope, service, config, ctx })
        }

        if (operation === "remediate") {
          return await executeRemediateWorkspace({ id, remediates, runId, runtime, scope, service, config, ctx })
        }

        if (typeof id !== "string" || !workspaceIdPattern.test(id)) {
          throw new AtomicError("invalid_input", { operation, sideEffectsPossible: false })
        }
        const workspace = await service.load(id)
        if (!leadOwnsWorkspace(workspace, ctx.sessionID)) {
          throw new AtomicError("unauthorized", {
            operation,
            sideEffectsPossible: false,
            message:
              operation === "inspect"
                ? "Only the workspace's lead session can inspect it."
                : "Only the workspace's lead session can mutate it from canonical.",
          })
        }
        if (operation === "inspect")
          return JSON.stringify({
            ...workspace,
            ...(workspace.run_id && runtime.backend.inspectRunChild
              ? { mergeQueue: await runtime.backend.inspectRunChild(id) }
              : {}),
          })
        if (scope.workspace) {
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
          if (operation === "promote") {
            if (workspace.run_id) return service.integrate(id)
            const audit = runtime.settings?.isolation?.audit
            return audit !== undefined ? service.promote(id, audit) : service.promote(id)
          }
          return service.cleanup(id)
        }
        return JSON.stringify(await runWithTeamLock(config, ctx.sessionID, { workspaceId: id }, apply))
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
