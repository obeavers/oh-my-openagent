import type { AtomicClient } from "./client"
import type { AtomicSessionFork } from "./contracts"

export type ForkAtomicChildSessionOptions = {
  readonly client: Pick<AtomicClient, "sessionFork" | "sessionShow">
  readonly cwd: string
  readonly parentSessionId: string
  readonly childSessionId: string
  readonly atTurn?: number
  readonly signal?: AbortSignal
  readonly warn?: (reason: string, error?: unknown) => void
}

/**
 * Best-effort fork of an Atomic parent session into a child session before child recording starts.
 * Never throws; returns `undefined` when inputs are ineligible or Atomic refuses.
 */
export async function forkAtomicChildSession(
  options: ForkAtomicChildSessionOptions,
): Promise<AtomicSessionFork | undefined> {
  const { client, cwd, parentSessionId, childSessionId, atTurn, signal, warn } = options
  if (parentSessionId.trim().length === 0 || childSessionId.trim().length === 0 || parentSessionId === childSessionId) {
    return undefined
  }
  try {
    const [ledger] = await client.sessionShow({ cwd, sessionId: parentSessionId, signal })
    const maxCommitted = Math.max(0, ledger.turn_count - 1)
    const resolvedTurn =
      atTurn !== undefined && Number.isSafeInteger(atTurn) && atTurn >= 0
        ? Math.min(atTurn, maxCommitted)
        : maxCommitted
    return await client.sessionFork({
      cwd,
      parentSessionId,
      childSessionId,
      atTurn: resolvedTurn,
      signal,
    })
  } catch (error) {
    warn?.("session_fork_failed", error)
    return undefined
  }
}
