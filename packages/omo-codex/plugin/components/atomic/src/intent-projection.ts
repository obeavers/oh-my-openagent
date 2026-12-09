import { randomUUID } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import { readFile, rename, rm, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { isAbsolute, join, relative, resolve } from "node:path"
import {
  AtomicError,
  applyIntentProjection,
  projectIntent,
  type AtomicClient,
  type IntentProjection,
} from "../../../../../atomic-core/src/index"

const DEFAULT_TIMEOUT_MS = 2_000

export type ProjectedBoulderWork = {
  readonly intent_id?: string
  readonly active_plan: string
  readonly worktree_path?: string
  readonly status?: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function parseWork(value: unknown): ProjectedBoulderWork | undefined {
  if (!isRecord(value)) return undefined
  if (typeof value["active_plan"] !== "string" || value["active_plan"].trim() === "") return undefined
  const status = typeof value["status"] === "string" ? value["status"] : undefined
  if (status === "completed" || status === "abandoned") return undefined
  const intentId =
    typeof value["intent_id"] === "string" && value["intent_id"].trim() !== "" ? value["intent_id"] : undefined
  const worktreePath =
    typeof value["worktree_path"] === "string" && value["worktree_path"].trim() !== ""
      ? value["worktree_path"]
      : undefined
  return {
    active_plan: value["active_plan"],
    ...(intentId === undefined ? {} : { intent_id: intentId }),
    ...(worktreePath === undefined ? {} : { worktree_path: worktreePath }),
    ...(status === undefined ? {} : { status }),
  }
}

function readActiveBoulderWorks(directory: string): readonly ProjectedBoulderWork[] {
  const boulderPath = join(directory, ".omo", "boulder.json")
  if (!existsSync(boulderPath)) return []
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(boulderPath, "utf8"))
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof Error) return []
    throw error
  }
  if (!isRecord(parsed) || Object.keys(parsed).length === 0) return []
  if (isRecord(parsed["works"])) {
    const works: ProjectedBoulderWork[] = []
    for (const entry of Object.values(parsed["works"])) {
      const work = parseWork(entry)
      if (work !== undefined) works.push(work)
    }
    return works
  }
  const single = parseWork(parsed)
  return single === undefined ? [] : [single]
}

function resolveTrackedPath(baseDirectory: string, trackedPath: string): string {
  return isAbsolute(trackedPath) ? resolve(trackedPath) : resolve(baseDirectory, trackedPath)
}

function resolveProjectedPlanPath(
  directory: string,
  work: Pick<ProjectedBoulderWork, "active_plan" | "worktree_path">,
): string {
  const absolutePlanPath = resolveTrackedPath(directory, work.active_plan)
  const worktreePath = work.worktree_path?.trim()
  if (!worktreePath) return absolutePlanPath
  const absoluteDirectory = resolve(directory)
  const relativePlanPath = relative(absoluteDirectory, absolutePlanPath)
  if (relativePlanPath.length === 0 || relativePlanPath.startsWith("..") || isAbsolute(relativePlanPath)) {
    return absolutePlanPath
  }
  const absoluteWorktreePath = resolveTrackedPath(directory, worktreePath)
  const worktreePlanPath = resolve(absoluteWorktreePath, relativePlanPath)
  return existsSync(worktreePlanPath) ? worktreePlanPath : absolutePlanPath
}

async function writePlanAtomic(path: string, content: string): Promise<void> {
  const temporary = `${path}.${randomUUID()}.tmp`
  try {
    await writeFile(temporary, content, { encoding: "utf8", flag: "wx" })
    await rename(temporary, path)
  } finally {
    await rm(temporary, { force: true })
  }
}

export type CodexIntentProjectionOptions = {
  readonly client: Pick<AtomicClient, "intentShow">
  readonly cwd: string
  readonly home?: string
  readonly timeoutMs?: number
  readonly readPlan?: (path: string) => Promise<string>
  readonly writePlan?: (path: string, content: string) => Promise<void>
  readonly activeWorks?: (directory: string) => readonly ProjectedBoulderWork[]
  readonly warn?: (message: string, details: Record<string, string>) => void
}

export function createCodexIntentProjection(options: CodexIntentProjectionOptions) {
  const warned = new Set<string>()
  const readPlan = options.readPlan ?? ((path: string) => readFile(path, "utf8"))
  const writePlan = options.writePlan ?? writePlanAtomic
  const activeWorks = options.activeWorks ?? readActiveBoulderWorks
  const home = options.home ?? homedir()
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS

  async function projection(intentId: string): Promise<IntentProjection | undefined> {
    try {
      const doc = await options.client.intentShow({
        cwd: options.cwd,
        id: intentId,
        signal: AbortSignal.timeout(timeoutMs),
      })
      return projectIntent(doc, intentId)
    } catch (error) {
      if (error instanceof AtomicError) {
        const key = `${intentId}:${error.code}`
        if (!warned.has(key)) {
          warned.add(key)
          options.warn?.("Atomic intent projection skipped", { intentId, code: error.code })
        }
        return undefined
      }
      throw error
    }
  }

  async function projectActiveWorks(filterIntentId?: string): Promise<number> {
    if (resolve(options.cwd) === resolve(home)) return 0
    const works = activeWorks(options.cwd)
    let updated = 0
    for (const work of works) {
      if (work.intent_id === undefined) continue
      if (filterIntentId !== undefined && work.intent_id !== filterIntentId) continue
      const projected = await projection(work.intent_id)
      if (projected === undefined) continue
      const planPath = resolveProjectedPlanPath(options.cwd, work)
      let current: string
      try {
        current = await readPlan(planPath)
      } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") continue
        throw error
      }
      const next = applyIntentProjection(current, projected)
      if (next !== current) {
        await writePlan(planPath, next)
        updated += 1
      }
    }
    return updated
  }

  return { projection, projectActiveWorks }
}
