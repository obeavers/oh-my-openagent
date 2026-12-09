import { readdir, readFile } from "node:fs/promises"
import { homedir } from "node:os"
import { basename, extname, join, resolve } from "node:path"
import * as z from "zod"
import {
  AtomicError,
  applyDistillation,
  distillationLedger,
  planDistillation,
  type AtomicClient,
  type AtomicMemoryKind,
  type DistillationCandidate,
  type DistillationLedger,
  type DistillationPlan,
  type DistillationReport,
} from "../../../../../atomic-core/src/index"

export const codexAtomicDistillInput = z.strictObject({
  operation: z.enum(["plan", "apply"]),
  intent_id: z
    .string()
    .refine((value) => value.trim() !== "" && !value.includes("\0"))
    .optional(),
})

export type CodexAtomicDistillInput = z.infer<typeof codexAtomicDistillInput>

function kindForNotepad(fileName: string): AtomicMemoryKind {
  const stem = basename(fileName, extname(fileName)).toLowerCase()
  if (stem === "decisions") return "decision"
  if (stem === "learnings") return "lesson"
  if (stem === "issues" || stem === "problems") return "constraint"
  return "context"
}

export async function discoverCodexDistillationCandidates(
  repository: string,
  home: string = homedir(),
): Promise<readonly DistillationCandidate[]> {
  if (resolve(repository) === resolve(home)) return []
  const root = join(repository, ".omo", "notepads")
  const plans = await readdir(root, { withFileTypes: true }).catch(() => [])
  const candidates: DistillationCandidate[] = []
  for (const plan of plans.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!plan.isDirectory()) continue
    const planDir = join(root, plan.name)
    const files = await readdir(planDir, { withFileTypes: true }).catch(() => [])
    for (const file of files.sort((a, b) => a.name.localeCompare(b.name))) {
      if (!file.isFile() || extname(file.name).toLowerCase() !== ".md") continue
      const text = await readFile(join(planDir, file.name), "utf8").catch(() => "")
      if (text.trim().length === 0) continue
      candidates.push({
        path: `.omo/notepads/${plan.name}/${file.name}`,
        kind: kindForNotepad(file.name),
        text,
      })
    }
  }
  return candidates
}

export function summarizeDistillationPlan(plan: DistillationPlan) {
  const counts = { create: 0, supersede: 0, retract: 0, keep: 0, skip_private: 0 }
  for (const action of plan.actions) counts[action.kind] += 1
  return { ...(plan.intentId === undefined ? {} : { intent_id: plan.intentId }), ...counts, actions: plan.actions }
}

export function compactDistillationSummary(plan: DistillationPlan) {
  const counts = { create: 0, supersede: 0, retract: 0, keep: 0, skip_private: 0 }
  for (const action of plan.actions) counts[action.kind] += 1
  const actionable = counts.create + counts.supersede + counts.retract
  return {
    ...(plan.intentId === undefined ? {} : { intent_id: plan.intentId }),
    ...counts,
    ...(actionable > 0
      ? { hint: `Run atomic_distill apply to sync ${actionable} project notepad change(s) into the Atomic vault.` }
      : {}),
  }
}

export type CodexAtomicDistillationOptions = {
  readonly client: Pick<AtomicClient, "memoryNew" | "memoryAttest" | "vaultSync" | "memoryShow">
  readonly cwd: string
  readonly repository: string
  readonly home?: string
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly ledger?: DistillationLedger
  readonly discover?: (repository: string) => Promise<readonly DistillationCandidate[]>
  readonly assignedIntent?: string
  readonly warn?: (message: string, code: string) => void
}

export function createCodexAtomicDistillation(options: CodexAtomicDistillationOptions) {
  const ledger = options.ledger ?? distillationLedger(options.repository, options.env ?? process.env)
  const discover = options.discover ?? ((repo: string) => discoverCodexDistillationCandidates(repo, options.home))

  async function plan(intentId?: string): Promise<DistillationPlan> {
    const resolvedIntent = intentId ?? options.assignedIntent
    const [candidates, entries] = await Promise.all([discover(options.repository), ledger.read()])
    return planDistillation(candidates, entries, resolvedIntent === undefined ? {} : { intentId: resolvedIntent })
  }

  async function apply(intentId?: string): Promise<DistillationReport> {
    return applyDistillation(await plan(intentId), {
      client: options.client,
      cwd: options.cwd,
      repository: options.repository,
      ledger,
    })
  }

  async function onIntentSubmitted(intentId?: string) {
    try {
      const planned = await plan(intentId)
      return compactDistillationSummary(planned)
    } catch (error) {
      options.warn?.(
        "Atomic post-submit_review distillation plan skipped",
        error instanceof AtomicError ? error.code : "unexpected_error",
      )
      return undefined
    }
  }

  return { plan, apply, onIntentSubmitted }
}
