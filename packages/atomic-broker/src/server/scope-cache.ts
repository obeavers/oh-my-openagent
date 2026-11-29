import type { AtomicClient } from "@oh-my-opencode/atomic-core"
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
      const c = cache.get(cwd)
      if (c && c.expires > now()) return c.value
      const value = load(cwd)
      cache.set(cwd, { expires: now() + 2000, value })
      void value.catch(() => {
        if (cache.get(cwd)?.value === value) cache.delete(cwd)
      })
      return value
    },
    invalidate(checkout?: string) {
      for (const key of cache.keys())
        if (!checkout || key === checkout || key.startsWith(checkout + "/")) cache.delete(key)
    },
  }
}
