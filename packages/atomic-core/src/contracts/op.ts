import * as z from "zod"

import { AtomicError } from "../errors"

const OpScopeSchema = z.object({ kind: z.string(), id: z.string().optional() })
const OpViewStateSchema = z.object({ view: z.object({ name: z.string(), state: z.string() }) })

const opEntryShape = {
  id: z.string(),
  parents: z.array(z.string()),
  kind: z.string(),
  relation: z.object({ kind: z.string(), target: z.string() }).nullable(),
  scope: OpScopeSchema,
  actor: z.object({ kind: z.string(), name: z.string() }),
  timestamp_utc: z.string(),
  verification: z.string(),
}

export const AtomicOpLogSchema = z.object({
  scope: OpScopeSchema,
  head_state: z.object({ state: z.string(), head: z.string().optional() }),
  entries: z.array(z.object({ ...opEntryShape, is_head: z.boolean() })),
})

export const AtomicOpDetailSchema = z.object({
  ...opEntryShape,
  before: OpViewStateSchema,
  delta: z.object({ after: OpViewStateSchema }),
  evidence: z.array(z.string()),
  loss_notes: z.array(z.unknown()),
  head_scopes: z.array(OpScopeSchema),
})

export type AtomicOpLog = z.infer<typeof AtomicOpLogSchema>
export type AtomicOpEntry = AtomicOpLog["entries"][number]
export type AtomicOpDetail = z.infer<typeof AtomicOpDetailSchema>

export type AtomicViewSplitPreview = {
  readonly source: string
  readonly draft: string
  readonly requested: readonly string[]
  readonly dependents: readonly string[]
  readonly moved: number
  readonly kept: number
}

const SPLIT_CHANGE = /^\s+(requested|dependent)\s+([A-Z2-7]+)$/
const SPLIT_SUMMARY = /Would create draft '(.+)' with (\d+) change\(s\); '(.+)' would keep (\d+) change\(s\)\.$/

/** `view split --dry-run` has no JSON form on 0.22.1, so its preview lines are parsed. */
export function parseAtomicViewSplitPreview(stdout: string): AtomicViewSplitPreview {
  const lines = stdout.split(/\r?\n/)
  const hashes = (label: string) =>
    lines.flatMap((line) => {
      const match = SPLIT_CHANGE.exec(line)
      return match?.[1] === label && match[2] !== undefined ? [match[2]] : []
    })
  const summary = lines.map((line) => SPLIT_SUMMARY.exec(line)).find((match) => match !== null)
  const [, draft, moved, source, kept] = summary ?? []
  const requested = hashes("requested")
  if (draft === undefined || source === undefined || requested.length === 0) {
    throw new AtomicError("invalid_response", {
      operation: "view split",
      sideEffectsPossible: false,
      message: "atomic view split --dry-run did not print the pinned preview",
      diagnostic: stdout,
    })
  }
  return { source, draft, requested, dependents: hashes("dependent"), moved: Number(moved), kept: Number(kept) }
}
