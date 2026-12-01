import type { AtomicClient } from "@oh-my-opencode/atomic-core"
const MAX_SCOPE_CACHE_ENTRIES = 256
export function createScopeCache(client: AtomicClient, now = Date.now) {
  const load = async (cwd: string) => {
    const s = await client.status({ cwd })
    return {
      repository: s.repository_root,
      view: s.view,
      state: s.state,
      clean: s.clean,
      needsReindex: s.needs_reindex,
    }
  }
  const cache = new Map<string, { expires: number; value: ReturnType<typeof load> }>()
  return {
    read(cwd: string) {
      const currentTime = now()
      const c = cache.get(cwd)
      if (c && c.expires > currentTime) {
        cache.delete(cwd)
        cache.set(cwd, c)
        return c.value
      }
      if (cache.size >= MAX_SCOPE_CACHE_ENTRIES) {
        for (const [key, entry] of cache) {
          if (entry.expires <= currentTime) cache.delete(key)
        }
        while (cache.size >= MAX_SCOPE_CACHE_ENTRIES) {
          const oldest = cache.keys().next().value
          if (oldest === undefined) break
          cache.delete(oldest)
        }
      }
      const value = load(cwd)
      cache.set(cwd, { expires: currentTime + 2000, value })
      void value.catch(() => {
        if (cache.get(cwd)?.value === value) cache.delete(cwd)
      })
      return value
    },
    invalidate(checkout?: string) {
      if (!checkout) {
        cache.clear()
        return
      }
      const trimmed = checkout.replace(/[\\/]+$/, "")
      const prefix = trimmed.length === 0 ? checkout : trimmed
      for (const key of cache.keys()) {
        if (
          key === checkout ||
          key === prefix ||
          key.startsWith(prefix + "/") ||
          key.startsWith(prefix + "\\") ||
          (trimmed.length === 0 && (key.startsWith("/") || key.startsWith("\\")))
        ) {
          cache.delete(key)
        }
      }
    },
  }
}
