import { randomUUID } from "node:crypto"
import { readFile, rename, rm, writeFile } from "node:fs/promises"

import {
  AtomicError,
  applyIntentProjection,
  projectIntent,
  type AtomicClient,
  type IntentProjection,
} from "@oh-my-opencode/atomic-core"
import { getActiveWorks, resolveBoulderPlanPathForWork } from "@oh-my-opencode/boulder-state"

import type { ComponentContext, SenpiExtensionAPI } from "../../extension/types"
import { readAtomicSession } from "./session"

export type IntentProjectionOptions = {
  readonly client: Pick<AtomicClient, "intentShow">
  readonly cwd: string
  readonly readPlan?: (path: string) => Promise<string>
  readonly writePlan?: (path: string, content: string) => Promise<void>
  readonly activeWorks?: (cwd: string) => ReturnType<typeof getActiveWorks>
}

async function writePlanAtomic(path: string, content: string): Promise<void> {
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`
  try {
    await writeFile(temporary, content, "utf8")
    await rename(temporary, path)
  } finally {
    await rm(temporary, { force: true }).catch(() => undefined)
  }
}

/**
 * Boulder work bound to an intent keeps its plan file as a projection of `intent show --json`:
 * the block is rewritten only when the intent's revision moved, so the file never carries a
 * second, diverging copy of the criteria and tasks.
 */
export function registerIntentProjection(
  pi: Pick<SenpiExtensionAPI, "on">,
  ctx: ComponentContext,
  options: IntentProjectionOptions,
): { readonly projectActiveWorks: () => Promise<void> } {
  const readPlan = options.readPlan ?? ((path) => readFile(path, "utf8"))
  const writePlan = options.writePlan ?? writePlanAtomic
  const activeWorks = options.activeWorks ?? getActiveWorks
  const warned = new Set<string>()
  const warn = (intentId: string, code: string) => {
    if (warned.has(`${intentId}:${code}`)) return
    warned.add(`${intentId}:${code}`)
    ctx.logger.warn("Atomic intent projection skipped", { intentId, code })
  }

  async function projection(intentId: string): Promise<IntentProjection | undefined> {
    try {
      return projectIntent(await options.client.intentShow({ cwd: options.cwd, id: intentId }), intentId)
    } catch (error) {
      if (!(error instanceof AtomicError)) throw error
      warn(intentId, error.code)
      return undefined
    }
  }

  async function projectActiveWorks(): Promise<void> {
    for (const work of activeWorks(options.cwd)) {
      if (work.intent_id === undefined) continue
      const projected = await projection(work.intent_id)
      if (projected === undefined) continue
      const planPath = resolveBoulderPlanPathForWork(options.cwd, work)
      let current: string
      try {
        current = await readPlan(planPath)
      } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") continue
        throw error
      }
      const next = applyIntentProjection(current, projected)
      if (next !== current) await writePlan(planPath, next)
    }
  }

  ctx.atomicIntentProjection = projection
  const sync = async (_event: unknown, eventCtx: unknown) => {
    if (readAtomicSession(eventCtx)?.cwd !== options.cwd) return
    await projectActiveWorks()
  }
  pi.on("session_start", sync)
  pi.on("agent_settled", sync, { hookLabel: "atomic.intent-projection" })
  return { projectActiveWorks }
}
