import type { AvailableCategory } from "../agents/dynamic-agent-prompt-builder"
import type { OhMyOpenCodeConfig } from "../config"
import type { Managers } from "../create-managers"
import type { SkillContext } from "./skill-context"
import type { PluginContext, ToolsRecord } from "./types"
import type { ToolRegistryFactories } from "./tool-registry-factories"
import type { OpenCodeAtomicRuntime } from "../features/atomic/runtime"
import { createAtomicToolsRecord } from "../features/atomic/tools"
import { createAtomicWorkspaceTool } from "../features/atomic/workspace-tool"
import { openCodeCompletionGate } from "../features/atomic/completion"
import { createAtomicGitBridgeTools } from "../features/atomic/git-bridge-tool"

import { isInteractiveBashEnabled } from "../interactive-bash-availability"
import { filterDisabledTools } from "../shared/disabled-tools"
import { log } from "../shared"
import { normalizeToolArgSchemas } from "./normalize-tool-arg-schemas"
import { createCoreTools } from "./tool-registry-core-tools"
import { defaultToolRegistryFactories } from "./tool-registry-factories"
import {
  createHashlineToolsRecord,
  createMonitorToolsRecord,
  createTaskToolsRecord,
  getTaskSystemEnabled,
} from "./tool-registry-gated-tools"
import { createTeamModeToolsRecord } from "./tool-registry-team-tools"
export { trimToolsToCap } from "./tool-registry-trimming"
import { trimToolsToCap } from "./tool-registry-trimming"

export type ToolRegistryResult = {
  filteredTools: ToolsRecord
  taskSystemEnabled: boolean
}

export function createToolRegistry(args: {
  ctx: PluginContext
  pluginConfig: OhMyOpenCodeConfig
  managers: Pick<
    Managers,
    | "backgroundManager"
    | "tmuxSessionManager"
    | "skillMcpManager"
    | "modelFallbackControllerAccessor"
    | "monitorManager"
    | "atomicTeamWorkspaces"
  >
  skillContext: SkillContext
  availableCategories: AvailableCategory[]
  interactiveBashEnabled?: boolean
  toolFactories?: Partial<ToolRegistryFactories>
  atomicRuntime?: OpenCodeAtomicRuntime
}): ToolRegistryResult {
  const {
    ctx,
    pluginConfig,
    managers,
    skillContext,
    availableCategories,
    interactiveBashEnabled = isInteractiveBashEnabled(),
    toolFactories,
  } = args
  const factories: ToolRegistryFactories = {
    ...defaultToolRegistryFactories,
    ...toolFactories,
  }
  const taskSystemEnabled = getTaskSystemEnabled(pluginConfig)
  const runtime = args.atomicRuntime?.kind === "active" ? args.atomicRuntime : undefined
  const kickoff = runtime?.kickoffIntent
  const workspace =
    runtime?.workspaceActive && managers.atomicTeamWorkspaces
      ? createAtomicWorkspaceTool({
          runtime,
          atomic: managers.atomicTeamWorkspaces,
          config: pluginConfig.team_mode,
          background: managers.backgroundManager,
        })
      : undefined
  const teamTools = createTeamModeToolsRecord({
    pluginConfig,
    ctx,
    managers,
    factories,
    atomicRuntime: args.atomicRuntime,
  })
  const allTools = {
    ...createCoreTools({
      ...(args.atomicRuntime?.kind === "active" ? { completeAtomic: openCodeCompletionGate(args.atomicRuntime) } : {}),
      ...(kickoff
        ? {
            kickoffIntent: (id: string, title: string, directory: string) =>
              kickoff(id, title, directory, ctx.client, true),
          }
        : {}),
      ctx,
      pluginConfig,
      managers,
      skillContext,
      availableCategories,
      factories,
    }),
    ...(interactiveBashEnabled ? { interactive_bash: factories.interactive_bash } : {}),
    ...teamTools,
    ...createMonitorToolsRecord({ pluginConfig, ctx, managers, factories }),
    ...createTaskToolsRecord({ taskSystemEnabled, pluginConfig, ctx, factories }),
    ...createHashlineToolsRecord({ pluginConfig, ctx, factories }),
    ...(args.atomicRuntime === undefined
      ? {}
      : createAtomicToolsRecord(args.atomicRuntime, pluginConfig.team_mode?.enabled, workspace)),
    ...createAtomicGitBridgeTools(pluginConfig.atomic),
  }

  const allToolNames = Object.keys(allTools)
  const teamToolCount = allToolNames.filter((toolName) => toolName.startsWith("team_")).length
  log("[tool-registry] Built tool registry", {
    totalTools: allToolNames.length,
    teamModeEnabled: pluginConfig.team_mode?.enabled ?? false,
    teamToolCount,
  })

  for (const toolDefinition of Object.values(allTools)) {
    normalizeToolArgSchemas(toolDefinition)
  }

  const filteredTools: ToolsRecord = filterDisabledTools(allTools, pluginConfig.disabled_tools)

  const maxTools = pluginConfig.experimental?.max_tools
  if (maxTools) {
    trimToolsToCap(filteredTools, maxTools)
  }

  return {
    filteredTools,
    taskSystemEnabled,
  }
}
