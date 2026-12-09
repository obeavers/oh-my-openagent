import type { OmoAtomicSettings } from "@oh-my-opencode/omo-config-core"
import type { AtomicClient } from "./client"
import { AtomicError, type AtomicErrorCode } from "./errors"

export type AtomicGitDisplacement =
  { readonly active: true; readonly view: string } | { readonly active: false; readonly reason: string }

export type AtomicGitDisplacementRequest = {
  readonly settings: Pick<OmoAtomicSettings, "displacement" | "git_bridge">
  readonly repository: string
  readonly view: string
  readonly state?: string
  readonly mutationRefusal?: AtomicErrorCode
  readonly hasGit?: boolean
  readonly signal?: AbortSignal
}

/**
 * Whether omo may displace the Git skill: the user opted into `displacement.git_master` and either the repository
 * has no `.git` directory (`hasGit === false`) or the Git bridge is enabled and `git shim verify` passed for the
 * repository's current view. Verification is cached per repository and discarded when the view or state changes;
 * nothing is spawned while either switch is off.
 */
export function createGitDisplacementGate(client: Pick<AtomicClient, "gitShimVerify">) {
  const verified = new Map<
    string,
    { readonly view: string; readonly state: string | undefined; readonly result: AtomicGitDisplacement }
  >()
  return async (request: AtomicGitDisplacementRequest): Promise<AtomicGitDisplacement> => {
    const { settings, repository, view, state } = request
    if (!settings.displacement.git_master) return { active: false, reason: "displacement.git_master is off" }
    if (request.mutationRefusal !== undefined) return { active: false, reason: request.mutationRefusal }
    if (request.hasGit === false) return { active: true, view }
    if (!settings.git_bridge.enabled) return { active: false, reason: "git_bridge is off" }
    const cached = verified.get(repository)
    if (cached?.view === view && cached.state === state) return cached.result
    try {
      await client.gitShimVerify({ cwd: repository, signal: request.signal })
    } catch (error) {
      if (!(error instanceof AtomicError)) throw error
      const result = { active: false as const, reason: `git shim verify failed: ${error.code}` }
      if (!error.retryable) verified.set(repository, { view, state, result })
      return result
    }
    const result = { active: true as const, view }
    verified.set(repository, { view, state, result })
    return result
  }
}
