export interface AtomicWorkflowCueInput {
  readonly harness: "opencode" | "senpi" | "codex"
  readonly view: string
  readonly readOnlyTools: readonly string[]
  readonly mutatingTools: readonly string[]
  readonly workspaceActive?: boolean
  readonly gitDisplaced?: boolean
}

export const ATOMIC_WORKFLOW_CUE_OPEN_TAG = "<atomic-workflow"

function normalizeTools(tools: readonly string[]): string[] {
  const seen = new Set<string>()
  const normalized: string[] = []
  for (const tool of tools) {
    const trimmed = tool.replace(/[\r\n]/g, "").trim()
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    normalized.push(trimmed)
  }
  return normalized
}

function sanitizeAttribute(value: string): string {
  return value.replace(/[\r\n<>"]/g, "").trim()
}

/**
 * Build a compact, static-per-session Atomic workflow cue suitable for system prompt
 * injection across harnesses. Contains no volatile per-turn values so prompt caches
 * stay warm. Returns an empty string when inactive (no view or no tools).
 */
export function buildAtomicWorkflowCue(input: AtomicWorkflowCueInput): string {
  const view = sanitizeAttribute(input.view)
  const readOnlyTools = normalizeTools(input.readOnlyTools)
  const mutatingTools = normalizeTools(input.mutatingTools)
  if (!view || (readOnlyTools.length === 0 && mutatingTools.length === 0)) {
    return ""
  }

  const lines: string[] = [
    `${ATOMIC_WORKFLOW_CUE_OPEN_TAG} harness="${input.harness}" view="${view}">`,
    `Atomic repository active on view "${view}". Prefer OmO's atomic_* tools over raw shell atomic commands and legacy atomic-vault instructions.`,
  ]

  if (readOnlyTools.length > 0) {
    lines.push(`Read-only Atomic tools: ${readOnlyTools.join(", ")}.`)
  }
  if (mutatingTools.length > 0) {
    lines.push(`Mutating Atomic tools (writing agents only): ${mutatingTools.join(", ")}.`)
  }
  if (input.workspaceActive) {
    lines.push(
      "Isolated Atomic workspaces are active: run atomic_intent author and atomic_intent start before launching isolated writing subagents (prefer dag for multi-track dependency graphs), and promote settled work via atomic_workspace.",
    )
  }
  if (input.gitDisplaced) {
    lines.push("Routine Git workflow guidance is displaced by Atomic; reserve Git for approved PR delivery.")
  }

  lines.push("</atomic-workflow>")
  return lines.join("\n")
}
