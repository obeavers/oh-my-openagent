import { ATOMIC_READ_ONLY_TOOL_NAMES } from "../shared/agent-tool-restrictions"
import type { AvailableTool } from "./dynamic-agent-prompt-types"

const ATOMIC_READ_ONLY_SET = new Set<string>(ATOMIC_READ_ONLY_TOOL_NAMES)

export function categorizeTools(toolNames: string[]): AvailableTool[] {
  return toolNames.map((name) => {
    let category: AvailableTool["category"] = "other"
    if (name.startsWith("lsp_")) {
      category = "lsp"
    } else if (name === "grep" || name === "glob") {
      category = "search"
    } else if (name.startsWith("session_")) {
      category = "session"
    } else if (name === "skill") {
      category = "command"
    } else if (name.startsWith("atomic_")) {
      category = "atomic"
    }
    return { name, category }
  })
}

function formatToolsForPrompt(tools: AvailableTool[]): string {
  const lspTools = tools.filter((tool) => tool.category === "lsp")
  const searchTools = tools.filter((tool) => tool.category === "search")

  const parts: string[] = []

  if (searchTools.length > 0) {
    parts.push(...searchTools.map((tool) => `\`${tool.name}\``))
  }

  if (lspTools.length > 0) {
    parts.push("`lsp_*`")
  }

  return parts.join(", ")
}

export function getToolsPromptDisplay(tools: AvailableTool[]): string {
  return formatToolsForPrompt(tools)
}

export function buildAtomicToolsSection(tools: AvailableTool[]): string {
  const atomicTools = tools.filter((tool) => tool.category === "atomic")
  if (atomicTools.length === 0) {
    return ""
  }

  const readOnly = atomicTools.filter((tool) => ATOMIC_READ_ONLY_SET.has(tool.name)).map((tool) => `\`${tool.name}\``)
  const mutating = atomicTools.filter((tool) => !ATOMIC_READ_ONLY_SET.has(tool.name)).map((tool) => `\`${tool.name}\``)

  const rows: string[] = ["#### Atomic Tools:", ""]
  if (readOnly.length > 0) {
    rows.push(
      `- ${readOnly.join(", ")} - **FREE** - Read-only Atomic VCS, graph, provenance, and vault context queries`,
    )
  }
  if (mutating.length > 0) {
    rows.push(
      `- ${mutating.join(", ")} - **WRITE** - Atomic intents, vault memories, journal rewind, and workspace management`,
    )
  }

  return rows.join("\n")
}
