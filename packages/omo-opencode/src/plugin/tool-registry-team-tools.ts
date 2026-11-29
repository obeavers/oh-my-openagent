import type { ToolDefinition } from "@opencode-ai/plugin"
import type { OhMyOpenCodeConfig } from "../config"
import type { Managers } from "../create-managers"
import type { PluginContext } from "./types"
import type { ToolRegistryFactories } from "./tool-registry-factories"
import type { OpenCodeAtomicRuntime } from "../features/atomic/runtime"
import type { TeamAtomicWorkspaces } from "../features/team-mode/team-runtime/atomic-member-workspace"
import { createAtomicWorkspaceTool } from "../features/atomic/workspace-tool"

export function getSisyphusJuniorModelOverride(agentOverride?: { model?: string }): string | undefined {
  return agentOverride?.model
}

export function createTeamModeToolsRecord(args: {
  readonly pluginConfig: OhMyOpenCodeConfig
  readonly ctx: PluginContext
  readonly managers: Pick<Managers, "backgroundManager" | "tmuxSessionManager" | "atomicTeamWorkspaces">
  readonly factories: ToolRegistryFactories
  readonly atomicRuntime?: OpenCodeAtomicRuntime
}): Record<string, ToolDefinition> {
  const { pluginConfig, ctx, managers, factories } = args
  if (!pluginConfig.team_mode?.enabled) return {}
  const runtime = args.atomicRuntime?.kind === "active" ? args.atomicRuntime : undefined
  const kickoff = runtime?.kickoffIntent
  const atomic = managers.atomicTeamWorkspaces
  const createDeps: [deps?: undefined, workspace?: TeamAtomicWorkspaces] =
    runtime?.teamIsolation && atomic ? [undefined, atomic] : []
  const deleteDeps: [deps?: undefined, workspace?: TeamAtomicWorkspaces] = atomic ? [undefined, atomic] : []

  return {
    ...(runtime?.workspaceActive && atomic
      ? {
          atomic_workspace: createAtomicWorkspaceTool({
            runtime,
            atomic,
            config: pluginConfig.team_mode,
            background: managers.backgroundManager,
          }),
        }
      : {}),
    team_create: factories.createTeamCreateTool(
      pluginConfig.team_mode,
      ctx.client,
      managers.backgroundManager,
      managers.tmuxSessionManager,
      {
        ...(kickoff
          ? {
              kickoffIntent: (id: string, title: string, directory: string) =>
                kickoff(id, title, directory, ctx.client),
            }
          : {}),
        userCategories: pluginConfig.categories,
        sisyphusJuniorModel: getSisyphusJuniorModelOverride(pluginConfig.agents?.["sisyphus-junior"]),
        agentOverrides: pluginConfig.agents,
        claudeCodeAgentsEnabled: pluginConfig.claude_code?.agents ?? true,
      },
      ...createDeps,
    ),
    team_delete: factories.createTeamDeleteTool(
      pluginConfig.team_mode,
      ctx.client,
      managers.backgroundManager,
      managers.tmuxSessionManager,
      ...deleteDeps,
    ),
    team_shutdown_request: factories.createTeamShutdownRequestTool(pluginConfig.team_mode, ctx.client),
    team_approve_shutdown: factories.createTeamApproveShutdownTool(pluginConfig.team_mode, ctx.client),
    team_reject_shutdown: factories.createTeamRejectShutdownTool(pluginConfig.team_mode, ctx.client),
    team_send_message: factories.createTeamSendMessageTool(pluginConfig.team_mode, ctx.client),
    team_task_create: kickoff
      ? factories.createTeamTaskCreateTool(pluginConfig.team_mode, ctx.client, undefined, true)
      : factories.createTeamTaskCreateTool(pluginConfig.team_mode, ctx.client),
    team_task_list: factories.createTeamTaskListTool(pluginConfig.team_mode, ctx.client),
    team_task_update: factories.createTeamTaskUpdateTool(pluginConfig.team_mode, ctx.client),
    team_task_get: factories.createTeamTaskGetTool(pluginConfig.team_mode, ctx.client),
    team_status: factories.createTeamStatusTool(pluginConfig.team_mode, ctx.client, managers.backgroundManager),
    team_list: factories.createTeamListTool(pluginConfig.team_mode, ctx.client),
  }
}
