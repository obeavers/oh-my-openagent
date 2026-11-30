import { createHash } from "node:crypto"
import {
  createAtomicContextService,
  type AtomicClient,
  type AtomicContextDiagnostic,
} from "@oh-my-opencode/atomic-core"
import type * as z from "zod"
import type { ContextParams, ContextReply, Scope } from "../protocol/wire-schema"
const hash = (input: string) => createHash("sha256").update(input).digest("hex")
export function createContextCache(client: AtomicClient, now = Date.now) {
  let epoch = 0
  type Result = z.infer<typeof ContextReply>
  const cache = new Map<string, { at: number; value: Result }>(),
    pending = new Map<string, Promise<Result>>()
  return {
    invalidate() {
      epoch++
      cache.clear()
    },
    async read(p: z.infer<typeof ContextParams>, scope: z.infer<typeof Scope>, signal: AbortSignal): Promise<Result> {
      const files = [...new Set(p.files)].sort(),
        limit = p.limit ?? p.policy.limit,
        budgetChars = p.budgetChars ?? p.policy.budget_chars
      const cacheKey = hash(
        JSON.stringify({
          view: scope.view,
          merkle: scope.state,
          intentId: p.intentId,
          role: p.role,
          vaultEpoch: epoch,
          files,
          tiers: p.tiers,
          tierInputs: { "vault-v1": { queryDigest: hash(p.query ?? ""), limit, budgetChars } },
        }),
      )
      const hit = cache.get(cacheKey)
      if (hit && now() - hit.at < p.policy.cache_ttl_ms) {
        cache.delete(cacheKey)
        cache.set(cacheKey, hit)
        return { ...hit.value, stale: scope.needsReindex, cache: "hit" }
      }
      let result = pending.get(cacheKey)
      if (!result) {
        let diagnostic: AtomicContextDiagnostic | undefined
        const service = createAtomicContextService({
          client,
          policy: { ...p.policy, cache_ttl_ms: 0 },
          warn: (d) => {
            diagnostic = d.code
          },
        })
        const request = { ...p, scope: { ...scope, cwd: p.cwd } }
        const generation = epoch
        result = service
          .prepare(request)
          .then((prepared) => service.retrieve(request, prepared))
          .then((ref) => {
            const value: Result = {
              selectedMemoryIds: ref && [...ref.selectedMemoryIds],
              reference: ref?.reference,
              stale: scope.needsReindex,
              diagnostic,
              cacheKey,
              cache: "miss",
            }
            if (ref && generation === epoch && p.policy.cache_ttl_ms) {
              cache.set(cacheKey, { at: now(), value })
              if (cache.size > 256) {
                const oldest = cache.keys().next().value
                if (oldest) cache.delete(oldest)
              }
            }
            return value
          })
          .finally(() => pending.delete(cacheKey))
        void result.catch(() => undefined)
        pending.set(cacheKey, result)
      }
      signal.throwIfAborted()
      let abort: (() => void) | undefined
      try {
        return await Promise.race([
          result,
          new Promise<never>((_, reject) => {
            abort = () => reject(signal.reason)
            signal.addEventListener("abort", abort, { once: true })
          }),
        ])
      } finally {
        if (abort) signal.removeEventListener("abort", abort)
      }
    },
  }
}
