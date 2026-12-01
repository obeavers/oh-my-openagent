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
 * Never throws; returns `undefined` when inputs are ineligible, parent has no turns yet, or Atomic refuses.
 */
export async function forkAtomicChildSession(
  options: ForkAtomicChildSessionOptions,
): Promise<AtomicSessionFork | undefined> {
  const { client, cwd, parentSessionId, childSessionId, atTurn, signal, warn } = options
  if (parentSessionId.trim().length === 0 || childSessionId.trim().length === 0 || parentSessionId === childSessionId) {
    return undefined
  }
  try {
    let resolvedTurn: number
    if (atTurn !== undefined && Number.isSafeInteger(atTurn) && atTurn >= 0) {
      resolvedTurn = atTurn
    } else {
      const [ledger] = await client.sessionShow({ cwd, sessionId: parentSessionId, signal })
      if (ledger.turn_count <= 0) return undefined
      resolvedTurn = ledger.turn_count - 1
    }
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
