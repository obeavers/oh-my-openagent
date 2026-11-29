import * as z from "zod"
const id = z.string().regex(/^atomic-[0-9a-f]{32}$/)
const hash = z.string().regex(/^[A-Z2-7]{52}$/)
export const MergeItem = z.object({
  runId: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/),
  workspace: id,
  generation: hash,
  hashes: z.array(hash),
  files: z.array(z.string()),
  intent: z.string().optional(),
  owner: z.string(),
  logicalChild: id,
  attempt: z.number().int().nonnegative(),
  phase: z.enum(["queued", "integrating", "integrated", "remediation", "abandoned"]),
  issue: z
    .object({
      kind: z.enum(["conflict", "materialization", "indeterminate"]),
      file: z.string().optional(),
      predecessor: id.optional(),
      predecessorHashes: z.array(hash),
      hashes: z.array(hash),
      message: z.string(),
      checkout: z.string().optional(),
    })
    .optional(),
})
export type MergeItem = z.infer<typeof MergeItem>
export const LeadUpdate = z.object({
  runId: z.string(),
  phase: z.enum(["updating", "updated", "blocked"]),
  message: z.string().optional(),
})
export type LeadUpdate = z.infer<typeof LeadUpdate>
export function remediationBrief(item: MergeItem) {
  if (item.phase !== "remediation" || !item.issue) return undefined
  return {
    kind: "remediation" as const,
    lead: item.owner,
    intent: item.intent,
    runId: item.runId,
    remediates: item.workspace,
    baseView: "omo-run-" + item.runId,
    conflict: item.issue,
    task: "Resolve the reported file against the current run view in a fresh child. Submit its own verified lifecycle receipt; never record a predecessor deletion or promote the original receipt.",
  }
}
export function queueStatus(state: { merges: Map<string, MergeItem>; leadUpdates: Map<string, LeadUpdate> }) {
  return { items: [...state.merges.values()], leadUpdates: [...state.leadUpdates.values()] }
}
