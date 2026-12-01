import { stripInvisibleAgentCharacters } from "./agent-display-names"

/**
 * Agent tool restrictions for session.prompt calls.
 * OpenCode SDK's session.prompt `tools` parameter expects boolean values.
 * true = tool allowed, false = tool denied.
 */

export const ATOMIC_READ_ONLY_TOOL_NAMES = [
  "atomic_vcs",
  "atomic_query",
  "atomic_why",
  "atomic_session",
  "atomic_context",
] as const

export const ATOMIC_MUTATING_TOOL_NAMES = [
  "atomic_intent",
  "atomic_memory",
  "atomic_sync",
  "atomic_workspace",
  "atomic_op",
  "atomic_git_bridge",
  "atomic_distill",
] as const

const ATOMIC_MUTATING_TOOL_DENYLIST: Record<string, boolean> = Object.fromEntries(
  ATOMIC_MUTATING_TOOL_NAMES.map((toolName) => [toolName, false]),
)

const TEAM_TOOL_DENYLIST: Record<string, boolean> = {
  team_create: false,
  team_delete: false,
  team_shutdown_request: false,
  team_approve_shutdown: false,
  team_reject_shutdown: false,
  team_send_message: false,
  team_task_create: false,
  team_task_list: false,
  team_task_update: false,
  team_task_get: false,
  team_status: false,
  team_list: false,
}

const EXPLORATION_AGENT_DENYLIST: Record<string, boolean> = {
  write: false,
  edit: false,
  task: false,
  call_omo_agent: false,
  ...ATOMIC_MUTATING_TOOL_DENYLIST,
}

const AGENT_RESTRICTIONS: Record<string, Record<string, boolean>> = {
  explore: EXPLORATION_AGENT_DENYLIST,

  librarian: EXPLORATION_AGENT_DENYLIST,

  oracle: {
    write: false,
    edit: false,
    task: false,
    call_omo_agent: false,
    ...ATOMIC_MUTATING_TOOL_DENYLIST,
  },

  metis: {
    write: false,
    edit: false,
    ...ATOMIC_MUTATING_TOOL_DENYLIST,
  },

  momus: {
    write: false,
    edit: false,
    ...ATOMIC_MUTATING_TOOL_DENYLIST,
  },

  "multimodal-looker": {
    ...ATOMIC_MUTATING_TOOL_DENYLIST,
    read: true,
  },

  "sisyphus-junior": {
    task: false,
  },
}

type AgentToolRestrictionsOptions = {
  includeTeamToolDenylist?: boolean
}

export function getAgentToolRestrictions(
  agentName: string,
  options: AgentToolRestrictionsOptions = {},
): Record<string, boolean> {
  const stripped = stripInvisibleAgentCharacters(agentName)
  const agentRestrictions =
    AGENT_RESTRICTIONS[stripped] ??
    Object.entries(AGENT_RESTRICTIONS).find(([key]) => key.toLowerCase() === stripped.toLowerCase())?.[1] ??
    {}

  return {
    ...(options.includeTeamToolDenylist === false ? {} : TEAM_TOOL_DENYLIST),
    ...agentRestrictions,
  }
}
