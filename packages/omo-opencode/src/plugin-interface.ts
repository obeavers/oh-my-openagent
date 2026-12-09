import type { PluginContext, PluginInterface, ToolsRecord } from "./plugin/types"
import type { OhMyOpenCodeConfig } from "./config"
import type { OpenCodeAtomicHooks } from "./features/atomic/hooks"
import { atomicCompletionOverrideCommand } from "@oh-my-opencode/atomic-core"
import type { createOpenCodeWhyInjector } from "./features/atomic/why-injector"

import { applyAgentVariant } from "./shared/agent-variant"
import { createChatParamsHandler } from "./plugin/chat-params"
import { createChatHeadersHandler } from "./plugin/chat-headers"
import { createChatMessageHandler } from "./plugin/chat-message"
import { createCommandExecuteBeforeHandler } from "./plugin/command-execute-before"
import { createMessagesTransformHandler } from "./plugin/messages-transform"
import { createSystemTransformHandler } from "./plugin/system-transform"
import { getUltraworkMessage } from "./hooks/keyword-detector/ultrawork"
import { createEventHandler } from "./plugin/event"
import { createToolDefinitionHandler } from "./plugin/tool-definition"
import { createToolExecuteAfterHandler } from "./plugin/tool-execute-after"
import { createToolExecuteBeforeHandler } from "./plugin/tool-execute-before"
import { showSkillSecurityNotice } from "./plugin/skill-security-notice"

import type { CreatedHooks } from "./create-hooks"
import type { Managers } from "./create-managers"
import { reconcileNativeModelPrompts } from "./agents/native-model-prompt"
import type { NativePromptContext } from "./agents/native-prompt-frame"
import { toolPromptSnippet } from "./agents/native-tool-snippet"
import { createSessionToolPermissionLookup } from "./plugin/session-tool-permissions"
import { rebaseSisyphusRuntimePrompt } from "./agents/sisyphus-runtime-prompt-reconciler"

export function createPluginInterface(args: {
  ctx: PluginContext
  pluginConfig: OhMyOpenCodeConfig
  firstMessageVariantGate: {
    shouldOverride: (sessionID: string) => boolean
    markApplied: (sessionID: string) => void
    markSessionCreated: (sessionInfo: { id?: string; title?: string; parentID?: string } | undefined) => void
    clear: (sessionID: string) => void
  }
  managers: Managers
  hooks: CreatedHooks
  tools: ToolsRecord
  atomicHooks?: OpenCodeAtomicHooks
  atomicOverride?: (sessionId: string, args: string) => Promise<string>
  atomicWhy?: ReturnType<typeof createOpenCodeWhyInjector>
  atomicWorkflowCue?: string
}): PluginInterface {
  const { ctx, pluginConfig, firstMessageVariantGate, managers, hooks, tools } = args
  const toolSnippets = Object.fromEntries(
    Object.entries(tools).map(([name, definition]) => [name, toolPromptSnippet(definition.description)]),
  )
  const sessionToolPermissions = createSessionToolPermissionLookup(ctx)
  const handleEvent = createEventHandler({
    ctx,
    pluginConfig,
    firstMessageVariantGate,
    managers,
    hooks,
  })
  const chatMessage = createChatMessageHandler({ ctx, pluginConfig, firstMessageVariantGate, hooks })
  const toolBefore = createToolExecuteBeforeHandler({
    ctx,
    hooks,
    backgroundManager: managers.backgroundManager,
    atomicWhy: args.atomicWhy?.before,
  })
  const toolAfter = createToolExecuteAfterHandler({ ctx, hooks })
  const { atomicHooks } = args

  return {
    tool: tools,

    "chat.params": async (input: unknown, output: unknown) => {
      const chatParamsInput = input as {
        agent?: string | { name?: string }
        model?: { providerID?: unknown; modelID?: unknown; id?: unknown }
        message?: { variant?: string }
      }
      const agentName = typeof chatParamsInput.agent === "string" ? chatParamsInput.agent : chatParamsInput.agent?.name
      const providerID = chatParamsInput.model?.providerID
      const rawModelID = chatParamsInput.model?.modelID ?? chatParamsInput.model?.id
      const modelID = typeof rawModelID === "string" ? rawModelID : undefined
      if (chatParamsInput.message && typeof providerID === "string" && modelID !== undefined) {
        applyAgentVariant(pluginConfig, agentName, chatParamsInput.message, { providerID, modelID })
      }
      const handler = createChatParamsHandler({
        client: ctx.client,
      })
      await handler(input, output)
    },

    "chat.headers": createChatHeadersHandler({ ctx }),

    "command.execute.before": createCommandExecuteBeforeHandler({
      directory: ctx.directory,
      hooks,
      mcpManager: managers.skillMcpManager,
      notify: (message) => showSkillSecurityNotice(ctx, message),
      ...(args.atomicOverride ? { atomicOverride: args.atomicOverride } : {}),
      ...(args.atomicHooks === undefined
        ? {}
        : { rewind: args.atomicHooks.rewind, atomicReview: args.atomicHooks.review }),
    }),

    "chat.message":
      atomicHooks === undefined
        ? chatMessage
        : async (input, output) => {
            await atomicHooks.onPrompt(input, output)
            await chatMessage(input, output)
          },

    "experimental.chat.messages.transform": createMessagesTransformHandler({
      hooks,
      atomicContext: atomicHooks?.contextTransform,
    }),

    "experimental.chat.system.transform": createSystemTransformHandler(
      pluginConfig.default_mode,
      getUltraworkMessage,
      hooks.keywordDetector,
      () => toolSnippets,
      sessionToolPermissions.lookup,
      args.atomicWorkflowCue,
    ),

    config: async (config) => {
      await managers.configHandler(config)
      if (args.atomicOverride) {
        config.command ??= {}
        config.command[atomicCompletionOverrideCommand] = {
          description: "Explicitly approve completing an Atomic intent with these unsettled workspaces",
          template: "Read the completion override result and report it. Do not retry a refused override.",
        }
      }
      for (const agent of Object.values(config.agent ?? {})) {
        if (!agent || typeof agent.prompt !== "string") continue
        const rules: NonNullable<NativePromptContext["toolPermissions"]> = []
        for (const [pattern, enabled] of Object.entries(config.tools ?? {})) {
          rules.push({ pattern, permission: enabled ? "allow" : "deny" })
        }
        for (const permissions of [config.permission, agent.permission]) {
          for (const [pattern, permission] of Object.entries(permissions ?? {})) {
            if (permission === "allow" || permission === "ask" || permission === "deny") {
              rules.push({ pattern, permission })
            } else if (typeof permission === "object" && permission !== null) {
              for (const [scope, action] of Object.entries(permission)) {
                if (action === "allow" || action === "ask" || action === "deny") {
                  rules.push({ pattern, permission: action, scope })
                }
              }
            }
          }
        }
        for (const pattern of pluginConfig.disabled_tools ?? []) rules.push({ pattern, permission: "deny" })
        const rewrite = (prompt: string): string => {
          const system = [prompt]
          reconcileNativeModelPrompts(system, undefined, toolSnippets, rules)
          return system[0]
        }
        const rewritten = rewrite(agent.prompt)
        rebaseSisyphusRuntimePrompt(agent.prompt, rewritten, rewrite)
        agent.prompt = rewritten
      }
    },

    event: async (input) => {
      atomicHooks?.onEvent(input.event)
      if (input.event.type === "session.deleted") args.atomicWhy?.forget(input.event.properties.info.id)
      sessionToolPermissions.observe(input)
      await handleEvent(input)
    },

    "tool.definition": createToolDefinitionHandler({
      hooks,
      onDefinition: (name, description) => {
        // OpenCode defines this error handler but never exposes it as a model tool.
        if (name !== "invalid") toolSnippets[name] = toolPromptSnippet(description)
      },
    }),

    "tool.execute.before":
      atomicHooks === undefined
        ? toolBefore
        : async (input, output) => {
            await toolBefore(input, output)
            await atomicHooks.beforeTool(input, output)
          },

    "tool.execute.after":
      atomicHooks === undefined
        ? toolAfter
        : async (input, output) => {
            await atomicHooks.afterTool(input, output)
            await toolAfter(input, output)
            await args.atomicWhy?.after(input, output)
          },
  }
}
