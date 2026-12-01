import type { Dirent } from "node:fs"
import { readdir, readFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join, resolve } from "node:path"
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
} from "@oh-my-opencode/atomic-core"
import { log } from "../../shared/logger"
import type { ActiveAtomicRuntime } from "./runtime"

function memoryKindForNoteFile(filename: string): AtomicMemoryKind {
  const stem = filename.toLowerCase().replace(/\.md$/, "")
  if (stem === "decisions") return "decision"
  if (stem === "learnings") return "lesson"
  if (stem === "issues" || stem === "problems") return "constraint"
  return "context"
}

export async function discoverOpenCodeDistillationCandidates(
  repository: string,
  home: string = homedir(),
): Promise<readonly DistillationCandidate[]> {
  if (resolve(repository) === resolve(home)) return []
  const notepadsRoot = join(repository, ".omo", "notepads")
  let plans: Dirent<string>[]
  try {
    plans = await readdir(notepadsRoot, { withFileTypes: true, encoding: "utf8" })
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return []
    throw error
  }
  const candidates: DistillationCandidate[] = []
  const planDirs = plans.filter((entry) => entry.isDirectory()).sort((a, b) => a.name.localeCompare(b.name))
  for (const planDir of planDirs) {
    const planPath = join(notepadsRoot, planDir.name)
    let entries: Dirent<string>[]
    try {
      entries = await readdir(planPath, { withFileTypes: true, encoding: "utf8" })
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") continue
      throw error
    }
    const markdownFiles = entries
      .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
      .sort((a, b) => a.name.localeCompare(b.name))
    for (const file of markdownFiles) {
      const content = await readFile(join(planPath, file.name), "utf8")
      const trimmed = content.trim()
      if (trimmed === "") continue
      candidates.push({
        path: `notepads/${planDir.name}/${file.name}`,
        text: trimmed,
        kind: memoryKindForNoteFile(file.name),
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

export type OpenCodeAtomicDistillationOptions = {
  readonly client: Pick<AtomicClient, "memoryNew" | "memoryAttest" | "vaultSync" | "memoryShow">
  readonly cwd: string
  readonly repository: string
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly assignedIntent: (sessionId: string) => Promise<string | undefined> | string | undefined
  readonly ledger?: DistillationLedger
  readonly discoverCandidates?: (repository: string) => Promise<readonly DistillationCandidate[]>
}

export type OpenCodeAtomicDistillation = {
  plan(sessionId: string, intentId?: string): Promise<DistillationPlan>
  apply(sessionId: string, intentId?: string): Promise<DistillationReport>
  onIntentSubmitted(intentId: string, sessionId: string): Promise<void>
}

export function createOpenCodeAtomicDistillation(
  options: OpenCodeAtomicDistillationOptions,
): OpenCodeAtomicDistillation {
  const ledger = options.ledger ?? distillationLedger(options.repository, options.env ?? process.env)
  const discover = options.discoverCandidates ?? discoverOpenCodeDistillationCandidates

  async function plan(sessionId: string, intentId?: string): Promise<DistillationPlan> {
    const candidates = await discover(options.repository)
    const resolvedIntent = intentId ?? (await options.assignedIntent(sessionId))
    return planDistillation(candidates, await ledger.read(), { intentId: resolvedIntent })
  }

  async function apply(sessionId: string, intentId?: string): Promise<DistillationReport> {
    return applyDistillation(await plan(sessionId, intentId), {
      client: options.client,
      cwd: options.cwd,
      repository: options.repository,
      ledger,
    })
  }

  return {
    plan,
    apply,
    async onIntentSubmitted(intentId, sessionId) {
      try {
        const report = await apply(sessionId, intentId)
        if (report.moves.length > 0) {
          log("[atomic] OpenCode post-intent distillation", { intentId, moves: report.moves.length })
        }
      } catch (error) {
        log("[atomic] OpenCode post-intent distillation skipped", {
          intentId,
          code: error instanceof AtomicError ? error.code : "unexpected_error",
        })
      }
    },
  }
}

export function createRuntimeAtomicDistillation(runtime: ActiveAtomicRuntime): OpenCodeAtomicDistillation {
  return createOpenCodeAtomicDistillation({
    client: runtime.ready.client,
    cwd: runtime.ready.repositoryRoot,
    repository: runtime.ready.repositoryRoot,
    assignedIntent: async (sessionId) => (await runtime.sessionOperations(sessionId)).assignedIntent(),
  })
}
