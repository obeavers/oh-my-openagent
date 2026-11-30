import { setTimeout as delay } from "node:timers/promises"
import { ATOMIC_LANE_DRAIN_MS, AtomicError, type AtomicClient } from "@oh-my-opencode/atomic-core"
import { getProcessStartIdentity, processOwnerProbe } from "@oh-my-opencode/isolation-core/process-identity"
import type { Live } from "./journal-replay"
async function evidence<T>(read: () => Promise<T>) {
  try {
    return await read()
  } catch (e) {
    if (e instanceof AtomicError) return undefined
    throw e
  }
}
export async function awaitOrphan(work: Live) {
  const { pid, startIdentity } = work
  if (!pid) {
    await delay(ATOMIC_LANE_DRAIN_MS)
    return true
  }
  const alive = async () => (await processOwnerProbe.pidAlive(pid, startIdentity ?? null)) !== "dead"
  const wait = async (until: number) => {
    while (await alive()) {
      const remaining = until - Date.now()
      if (remaining <= 0) return false
      await delay(Math.min(remaining, 50))
    }
    return true
  }
  if (await wait(work.at + work.session.timeoutMs)) return true
  // Never signal a recycled pid, or an unidentifiable process on a Node host.
  for (const signal of ["SIGTERM", "SIGKILL"] as const) {
    if (!startIdentity || (await getProcessStartIdentity(pid)) !== startIdentity) return !(await alive())
    try {
      process.kill(pid, signal)
    } catch (e) {
      if (e instanceof Error && "code" in e && e.code === "ESRCH") return true
      if (e instanceof Error && "code" in e && e.code === "EPERM") return false
      throw e
    }
    if (await wait(Date.now() + 1000)) return true
  }
  return false
}
export function recoveryEvidence(client: AtomicClient, work: Live) {
  const { session, event } = work,
    call = () => ({ cwd: session.cwd, signal: AbortSignal.timeout(session.timeoutMs) })
  const turn = event.payload.turn_number ?? event.payload.turn
  return {
    async health() {
      const status = await evidence(() => client.agentStatus(call()))
      const verb = status?.hook_sessions?.find((s) => s.agent === event.agent && s.session_id === session.sessionId)
        ?.health.verbs[event.verb]
      return verb?.outcome === "ok" && Date.parse(verb.last_ok ?? "") >= work.at
    },
    async lifecycle() {
      const status = await evidence(() => client.lifecycleStatus(call()))
      const owned = [...(status?.lifecycles ?? []), ...(status?.stale_lifecycles ?? [])].find(
        (r) =>
          r.run_id === session.lifecycleRunId && r.owner_agent === "omo" && r.owner_session_id === session.sessionId,
      )
      const row = status?.turns.find(
        (t) => t.run_id === session.lifecycleRunId && t.session_id === session.sessionId && t.turn_number === turn,
      )
      return {
        row,
        owned,
        ttl:
          owned && typeof owned.expires_at === "number" && typeof owned.updated_at === "number"
            ? owned.expires_at - owned.updated_at
            : undefined,
      }
    },
    async ledger() {
      const ledger = await evidence(() => client.sessionShow({ ...call(), sessionId: session.sessionId }))
      const head = ledger?.[0]
      return typeof turn === "number" && !!head && head.session_id === session.sessionId && head.turn_count >= turn
    },
    async verified() {
      try {
        await client.agentRepairVerify({ ...call(), sessionId: session.sessionId })
        return true
      } catch (e) {
        if (e instanceof AtomicError) return false
        throw e
      }
    },
  }
}
