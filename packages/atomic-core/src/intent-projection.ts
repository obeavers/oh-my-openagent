import { atomicIntentRevision } from "./client-intent"
import type { AtomicIntentDocument } from "./contracts"

export type IntentProjectionItem = { readonly text: string; readonly done: boolean }

export type IntentProjection = {
  readonly intentId: string
  readonly revision: string
  readonly title?: string
  readonly status: string
  readonly criteria: readonly IntentProjectionItem[]
  readonly tasks: readonly IntentProjectionItem[]
  readonly checklist: {
    readonly total: number
    readonly completed: number
    readonly remaining: number
    readonly nextTaskLabel: string | null
  }
}

const DONE_STATUSES = new Set(["done", "met", "complete", "completed", "pass", "passed", "satisfied"])
const MARKER = /^<!-- atomic-intent-projection: (\S+) revision=(\S+) -->$/m
const SECTION_START = "<!-- atomic-intent-projection: "
const SECTION_END = "<!-- /atomic-intent-projection -->"

function isDone(status: string): boolean {
  return DONE_STATUSES.has(status.trim().toLowerCase())
}

/**
 * The intent document is the source of truth; every field here derives from `intent show --json`.
 * `intentId` is the key the caller is bound to (`intent list` keys like `PROJ::author::1`), since the
 * document's `@id` carries the vault ULID instead.
 */
export function projectIntent(intent: AtomicIntentDocument, intentId?: string): IntentProjection {
  const criteria = (intent.hasAcceptanceCriterion ?? []).map((item) => ({
    text: item.text,
    done: isDone(item.acStatus),
  }))
  const tasks = (intent.hasTask ?? []).map((item) => ({ text: item.text, done: isDone(item.taskStatus) }))
  const tracked = tasks.length > 0 ? tasks : criteria
  const completed = tracked.filter((item) => item.done).length
  const next = tracked.find((item) => !item.done)
  return {
    intentId: intentId ?? intent["@id"].replace(/^urn:atomic:intent:/, ""),
    revision: atomicIntentRevision(intent),
    ...(intent.title === undefined ? {} : { title: intent.title }),
    status: intent.status,
    criteria,
    tasks,
    checklist: {
      total: tracked.length,
      completed,
      remaining: tracked.length - completed,
      nextTaskLabel: next === undefined ? null : next.text,
    },
  }
}

function checkbox(item: IntentProjectionItem): string {
  return `- [${item.done ? "x" : " "}] ${item.text}`
}

/** The markdown block a plan file carries as its projection of the bound intent. */
function renderIntentProjection(projection: IntentProjection): string {
  const lines = [
    `${SECTION_START}${projection.intentId} revision=${projection.revision} -->`,
    `## Atomic Intent ${projection.intentId}${projection.title === undefined ? "" : `: ${projection.title}`}`,
    "",
    `Status: ${projection.status}. Source of truth: \`atomic intent show ${projection.intentId} --json\`; edit the intent, not this block.`,
    "",
    "### Acceptance Criteria",
    ...(projection.criteria.length === 0 ? ["- (none recorded)"] : projection.criteria.map(checkbox)),
    "",
    "### Tasks",
    ...(projection.tasks.length === 0 ? ["- (none recorded)"] : projection.tasks.map(checkbox)),
    SECTION_END,
  ]
  return lines.join("\n")
}

/** The intent id and revision a plan file already projects, if any. */
export function readIntentProjectionMarker(
  markdown: string,
): { readonly intentId: string; readonly revision: string } | undefined {
  const match = MARKER.exec(markdown)
  return match === null ? undefined : { intentId: match[1] ?? "", revision: match[2] ?? "" }
}

/**
 * Replaces the plan's projection block, or appends one, and returns the unchanged input when the
 * projected revision is already current, so a file is rewritten only when the intent moved.
 */
export function applyIntentProjection(markdown: string, projection: IntentProjection): string {
  const marker = readIntentProjectionMarker(markdown)
  if (marker?.intentId === projection.intentId && marker.revision === projection.revision) return markdown
  const block = renderIntentProjection(projection)
  const start = markdown.indexOf(SECTION_START)
  const end = markdown.indexOf(SECTION_END)
  if (start !== -1 && end > start) {
    return `${markdown.slice(0, start)}${block}${markdown.slice(end + SECTION_END.length)}`
  }
  const separator = markdown.length === 0 ? "" : markdown.endsWith("\n") ? "\n" : "\n\n"
  return `${markdown}${separator}${block}\n`
}
