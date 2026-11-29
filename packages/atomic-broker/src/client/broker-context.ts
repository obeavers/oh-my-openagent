import type { AtomicContextDiagnostic, AtomicContextRequest, AtomicContextService } from "@oh-my-opencode/atomic-core"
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
  const warned = new Map<string, Set<string>>()
  const retrieve = async (p: AtomicContextRequest) => {
    const { scope, signal, ...rest } = p
    const r = ContextReply.parse(
      await connection.request(
        "atomic/context",
        { ...rest, files: p.files ?? [], cwd: scope.cwd, policy, tiers: ["vault-v1"] },
        { signal },
      ),
    )
    const codes = warned.get(p.sessionId) ?? new Set()
    if (r.diagnostic && !codes.has(r.diagnostic)) {
      warn({ sessionId: p.sessionId, code: r.diagnostic })
      codes.add(r.diagnostic)
      warned.set(p.sessionId, codes)
    }
    return r.reference
      ? { reference: r.reference, stale: r.stale, cacheKey: r.cacheKey, selectedMemoryIds: r.selectedMemoryIds ?? [] }
      : undefined
  }
  return {
    prepare: local.prepare,
    search: local.search,
    retrieve,
    inject: async (p) => (policy.enabled ? retrieve(p) : undefined),
    invalidate(repository) {
      void connection
        .request("atomic/context.invalidate", { repository })
        .catch(() => warn({ sessionId: "broker", code: "broker_unavailable" }))
    },
    forgetSession(id) {
      warned.delete(id)
    },
  }
}
