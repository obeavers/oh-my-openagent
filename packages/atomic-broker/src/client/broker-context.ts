import {
  AtomicError,
  type AtomicContextDiagnostic,
  type AtomicContextRequest,
  type AtomicContextService,
} from "@oh-my-opencode/atomic-core"
import type { OmoAtomicContextSettings } from "@oh-my-opencode/omo-config-core"
import { ContextReply } from "../protocol/wire-schema"
import type { BrokerConnection } from "./broker-connection"
export type ContextWarn = (d: { sessionId: string; code: AtomicContextDiagnostic }) => void
export function brokerContext(
  connection: BrokerConnection,
  local: AtomicContextService,
  policy: OmoAtomicContextSettings,
  warn: ContextWarn,
): AtomicContextService {
  const warned = new Map<string, Set<AtomicContextDiagnostic>>()
  const warnOnce = (sessionId: string, code: AtomicContextDiagnostic) => {
    const codes = warned.get(sessionId) ?? new Set<AtomicContextDiagnostic>()
    if (codes.has(code)) return
    codes.add(code)
    warned.set(sessionId, codes)
    warn({ sessionId, code })
  }
  const retrieve = async (p: AtomicContextRequest) => {
    const { scope, signal, ...rest } = p
    const r = ContextReply.parse(
      await connection.request(
        "atomic/context",
        { ...rest, files: p.files ?? [], cwd: scope.cwd, policy, tiers: ["vault-v1"] },
        { signal },
      ),
    )
    if (r.diagnostic) warnOnce(p.sessionId, r.diagnostic)
    return r.reference
      ? { reference: r.reference, stale: r.stale, cacheKey: r.cacheKey, selectedMemoryIds: r.selectedMemoryIds ?? [] }
      : undefined
  }
  return {
    prepare: local.prepare,
    prepareState: local.prepareState,
    search: local.search,
    retrieve,
    async inject(p, prepared) {
      if (!policy.enabled || p.signal?.aborted) return undefined
      try {
        return await retrieve(p)
      } catch (error) {
        if (p.signal?.aborted || (error instanceof AtomicError && error.code === "cancelled")) return undefined
        warnOnce(p.sessionId, error instanceof AtomicError ? error.code : "broker_unavailable")
        try {
          return await local.inject(p, prepared)
        } catch (fallbackError) {
          if (p.signal?.aborted || (fallbackError instanceof AtomicError && fallbackError.code === "cancelled"))
            return undefined
          warnOnce(p.sessionId, fallbackError instanceof AtomicError ? fallbackError.code : "broker_unavailable")
          return undefined
        }
      }
    },
    invalidate(repository) {
      local.invalidate(repository)
      void connection
        .request("atomic/context.invalidate", { repository })
        .catch(() => warn({ sessionId: "broker", code: "broker_unavailable" }))
    },
    forgetSession(id) {
      warned.delete(id)
      local.forgetSession(id)
    },
  }
}
