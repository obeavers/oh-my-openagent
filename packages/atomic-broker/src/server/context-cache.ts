import { createHash } from "node:crypto"
import {
  createAtomicContextService,
  type AtomicClient,
  type AtomicContextDiagnostic,
  type AtomicPreparedContextState,
} from "@oh-my-opencode/atomic-core"
import type * as z from "zod"
import type { ContextParams, ContextReply, Scope } from "../protocol/wire-schema"

const MAX_PREPARED_CACHE = 128
const MAX_RESULT_CACHE = 256
const hash = (input: string) => createHash("sha256").update(input).digest("hex")

function putLru<T>(cache: Map<string, T>, key: string, value: T, maxSize: number) {
  cache.delete(key)
  cache.set(key, value)
  if (cache.size > maxSize) {
    const oldest = cache.keys().next().value
    if (oldest !== undefined) cache.delete(oldest)
  }
}

export function createContextCache(client: AtomicClient, now = Date.now) {
  let epoch = 0
  type Result = z.infer<typeof ContextReply>
  // Layer 1: repo-state preparation (intentShow + queryEntities), shared across different prompts.
  const preparedCache = new Map<string, { at: number; value: AtomicPreparedContextState }>()
  const preparedPending = new Map<string, Promise<AtomicPreparedContextState>>()
  // Layer 2: query-specific rendered context results.
  const resultCache = new Map<string, { at: number; value: Result }>()
  const resultPending = new Map<string, Promise<Result>>()

  return {
    invalidate() {
      epoch++
      preparedCache.clear()
      resultCache.clear()
    },
    async read(p: z.infer<typeof ContextParams>, scope: z.infer<typeof Scope>, signal: AbortSignal): Promise<Result> {
      const files = [...new Set(p.files)].sort()
      const limit = p.limit ?? p.policy.limit
      const budgetChars = p.budgetChars ?? p.policy.budget_chars
      const repoState = {
        view: scope.view,
        merkle: scope.state,
        intentId: p.intentId,
        role: p.role,
        vaultEpoch: epoch,
        files,
        tiers: p.tiers,
      }
      const preparedKey = hash(JSON.stringify(repoState))
      const cacheKey = hash(
        JSON.stringify({
          ...repoState,
          tierInputs: { "vault-v1": { queryDigest: hash(p.query ?? ""), limit, budgetChars } },
        }),
      )

      const hit = resultCache.get(cacheKey)
      if (hit && now() - hit.at < p.policy.cache_ttl_ms) {
        resultCache.delete(cacheKey)
        resultCache.set(cacheKey, hit)
        return { ...hit.value, stale: scope.needsReindex, cache: "hit" }
      }

      const loadPrepared = (generation: number): Promise<AtomicPreparedContextState> => {
        const preparedHit = preparedCache.get(preparedKey)
        if (preparedHit && now() - preparedHit.at < p.policy.cache_ttl_ms) {
          preparedCache.delete(preparedKey)
          preparedCache.set(preparedKey, preparedHit)
          return Promise.resolve(preparedHit.value)
        }
        let inFlight = preparedPending.get(preparedKey)
        if (!inFlight) {
          const stateService = createAtomicContextService({
            client,
            policy: { ...p.policy, cache_ttl_ms: 0 },
            warn: () => {},
          })
          inFlight = stateService
            .prepareState({ scope: { ...scope, cwd: p.cwd }, sessionId: p.sessionId, intentId: p.intentId, files })
            .then((state) => {
              if (generation === epoch && p.policy.cache_ttl_ms > 0) {
                putLru(preparedCache, preparedKey, { at: now(), value: state }, MAX_PREPARED_CACHE)
              }
              return state
            })
            .finally(() => preparedPending.delete(preparedKey))
          void inFlight.catch(() => undefined)
          preparedPending.set(preparedKey, inFlight)
        }
        return inFlight
      }

      let result = resultPending.get(cacheKey)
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
        result = loadPrepared(generation)
          .then((state) => {
            if (state.diagnostic !== undefined) diagnostic ??= state.diagnostic
            return service.prepare(request, state)
          })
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
            if (ref && generation === epoch && p.policy.cache_ttl_ms > 0) {
              putLru(resultCache, cacheKey, { at: now(), value }, MAX_RESULT_CACHE)
            }
            return value
          })
          .finally(() => resultPending.delete(cacheKey))
        void result.catch(() => undefined)
        resultPending.set(cacheKey, result)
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
