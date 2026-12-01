import {
  createAtomicWorkspaceService,
  locateAtomicRepository,
  probeAtomic,
  type AtomicCleanupResult,
} from "@oh-my-opencode/atomic-core"
import { atomicProcessOptions } from "../../features/atomic/runtime"
import { loadOmoOpenCodeConfigChain } from "../../plugin-config/omo-config-chain"
import { log } from "../../shared/logger"
import type { AtomicWorkspaceSweepSummary } from "./types"

type AtomicPolicy = ReturnType<typeof loadOmoOpenCodeConfigChain>["atomic"]

export interface AtomicSweepDeps {
  readonly loadPolicy?: (cwd: string) => AtomicPolicy
  readonly locate?: typeof locateAtomicRepository
  readonly probe?: typeof probeAtomic
  readonly createService?: typeof createAtomicWorkspaceService
}

function summarizeResults(results: readonly AtomicCleanupResult[]): AtomicWorkspaceSweepSummary {
  const cleaned: string[] = []
  const retained: { workspaceId: string; reason: string }[] = []
  for (const result of results) {
    if (result.kind === "cleaned") cleaned.push(result.descriptor.workspace_id)
    else retained.push({ workspaceId: result.workspaceId, reason: result.reason })
  }
  return { cleaned, retained }
}

export async function sweepAtomicWorkspaces(
  repo: string,
  options: { readonly apply: boolean; readonly home: string },
  deps: AtomicSweepDeps = {},
): Promise<AtomicWorkspaceSweepSummary | undefined> {
  if (!options.apply) return undefined
  const policy = (deps.loadPolicy ?? ((cwd) => loadOmoOpenCodeConfigChain(cwd).atomic))(repo)
  if (!policy.authorized || policy.settings.isolation.enabled === false) return undefined
  const location = await (deps.locate ?? locateAtomicRepository)(repo)
  if (location === undefined) return undefined
  try {
    const ready = await (deps.probe ?? probeAtomic)({
      cwd: location.repository,
      policy,
      signal: AbortSignal.timeout(5000),
      ...atomicProcessOptions(),
    })
    if (ready.kind !== "ready" || !ready.capabilities.mutations || ready.identity !== "present") {
      return undefined
    }
    const service = await (deps.createService ?? createAtomicWorkspaceService)({
      authorization: ready,
      isolation: policy.settings.isolation,
      home: options.home,
      sandboxRoot: policy.settings.isolation.sandbox_root,
      timeoutMs: policy.settings.isolation.timeout_ms,
      recorderHealthy: () => false,
      invalidateContext: () => undefined,
      warn: (message) => log(`[atomic] worktree-sweep: ${message}`),
    })
    try {
      const results = await service.sweep()
      return summarizeResults(results)
    } finally {
      service.dispose()
    }
  } catch (error) {
    log("[atomic] worktree-sweep atomic workspace sweep failed", {
      repo,
      error: error instanceof Error ? error.message : String(error),
    })
    return undefined
  }
}
