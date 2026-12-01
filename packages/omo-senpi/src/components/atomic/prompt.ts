import type { BeforeAgentStartEventResult } from "@code-yeongyu/senpi"
import {
  ATOMIC_WORKFLOW_CUE_OPEN_TAG,
  formatAtomicContextReference,
  type AtomicContextReference,
} from "@oh-my-opencode/atomic-core"

const START = "<!-- omo-atomic:start -->"
const END = "<!-- omo-atomic:end -->"

function atomicPromptResult(
  systemPrompt: string,
  context: AtomicContextReference | undefined,
  workflowCue: string | undefined,
): BeforeAgentStartEventResult | undefined {
  const start = systemPrompt.indexOf(START)
  const end = start === -1 ? -1 : systemPrompt.indexOf(END, start + START.length)
  const prefixEnd = start >= 2 && systemPrompt.slice(start - 2, start) === "\n\n" ? start - 2 : start
  const stripped = end === -1 ? systemPrompt : systemPrompt.slice(0, prefixEnd) + systemPrompt.slice(end + END.length)
  const cue = workflowCue?.trim()
  const base =
    cue && !stripped.includes(ATOMIC_WORKFLOW_CUE_OPEN_TAG)
      ? stripped.length > 0
        ? `${stripped}\n\n${cue}`
        : cue
      : stripped
  if (context === undefined && base === systemPrompt) return undefined
  return {
    ...(base === systemPrompt ? {} : { systemPrompt: base }),
    ...(context === undefined
      ? {}
      : {
          message: {
            customType: "omo-atomic:vault-context",
            content: formatAtomicContextReference(context),
            display: false,
          },
        }),
  }
}

export function createAtomicPromptHandler<T>(options: {
  readonly session: (context: unknown) => T | undefined
  readonly lookup: (prompt: string, session: T, context: unknown) => Promise<AtomicContextReference | undefined>
  readonly workflowCue?: string
}) {
  return async (event: unknown, context: unknown): Promise<BeforeAgentStartEventResult | undefined> => {
    if (
      typeof event !== "object" ||
      event === null ||
      !("systemPrompt" in event) ||
      typeof event.systemPrompt !== "string"
    )
      return undefined
    const session = options.session(context)
    if (session === undefined) return undefined
    const reference =
      (!("preview" in event) || event.preview !== true) &&
      "trigger" in event &&
      event.trigger === "prompt" &&
      "prompt" in event &&
      typeof event.prompt === "string"
        ? await options.lookup(event.prompt.slice(0, 4096), session, context)
        : undefined
    return atomicPromptResult(event.systemPrompt, reference, options.workflowCue)
  }
}
