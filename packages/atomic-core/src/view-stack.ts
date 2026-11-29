import type { AtomicClient } from "./client"
import type { AtomicCallOptions } from "./client-runner"
import { AtomicError } from "./errors"

type StackRequest = AtomicCallOptions & { readonly view: string; readonly limit: number }
type Draft = {
  readonly position: number
  readonly draft: string
  readonly change: string
  readonly message: string
  readonly dependents: readonly string[]
}

/**
 * Proposes one draft per own change of a view, oldest first, and asks Atomic's dependency engine through a
 * cascading dry-run split which later changes each draft would carry. Nothing is created or published.
 */
export async function readAtomicViewStack(
  client: Pick<AtomicClient, "viewList" | "log" | "viewSplitPreview">,
  request: StackRequest,
) {
  const { view: name, limit, ...call } = request
  const view = (await client.viewList(call)).views.find((candidate) => candidate.name === name)
  if (view === undefined) {
    throw new AtomicError("invalid_input", {
      operation: "view split",
      sideEffectsPossible: false,
      message: `View ${name} does not exist in this repository.`,
    })
  }
  const count = Math.min(view.own_change_count, limit)
  const changes = count === 0 ? [] : [...(await client.log({ ...call, view: name, limit: count }))].reverse()
  const drafts: Draft[] = []
  for (const [index, change] of changes.entries()) {
    const draft = `${name}-stack-${index + 1}`
    const preview = await client.viewSplitPreview({ ...call, from: name, name: draft, change: change.hash })
    drafts.push({
      position: index + 1,
      draft,
      change: change.hash,
      message: change.message,
      dependents: preview.dependents,
    })
  }
  return {
    view: name,
    parent: view.parent,
    truncated: view.own_change_count > count,
    stack: drafts.map((entry) => ({
      ...entry,
      depends_on: drafts.filter((other) => other.dependents.includes(entry.change)).map((other) => other.draft),
    })),
  }
}
