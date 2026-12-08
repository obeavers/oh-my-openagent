import type { AtomicClient, AtomicStatus } from "@oh-my-opencode/atomic-core"

const MAX_SCOPE_CACHE_ENTRIES = 256
const SCOPE_TTL_MS = 2000

type ScopeValue = {
  repository: string
  view: string
  state: string
  clean: boolean
  needsReindex: boolean
}

function toScope(status: AtomicStatus): ScopeValue {
  return {
    repository: status.repository_root,
    view: status.view,
    state: status.state,
    clean: status.clean,
    needsReindex: status.needs_reindex,
  }
}

type AtomicViewList = Awaited<ReturnType<AtomicClient["viewList"]>>

function toScopeFromViewList(list: AtomicViewList): ScopeValue {
  const current = list.views.find((entry) => entry.name === list.current_view)
  return {
    repository: list.repository_root,
    view: list.current_view,
    state: current?.state ?? "",
    clean: true,
    needsReindex: false,
  }
}

export function createScopeCache(client: AtomicClient, now = Date.now) {
  type Entry = { expires: number; value: Promise<ScopeValue>; raw?: AtomicStatus }
  const cache = new Map<string, Entry>()

  function evictIfNeeded(currentTime: number) {
    if (cache.size < MAX_SCOPE_CACHE_ENTRIES) return
    for (const [key, entry] of cache) {
      if (entry.expires <= currentTime) cache.delete(key)
    }
    while (cache.size >= MAX_SCOPE_CACHE_ENTRIES) {
      const oldest = cache.keys().next().value
      if (oldest === undefined) break
      cache.delete(oldest)
    }
  }

  return {
    seed(cwd: string, status: AtomicStatus) {
      const currentTime = now()
      evictIfNeeded(currentTime)
      cache.delete(cwd)
      cache.set(cwd, { expires: currentTime + SCOPE_TTL_MS, value: Promise.resolve(toScope(status)), raw: status })
    },
    peek(cwd: string): AtomicStatus | undefined {
      const entry = cache.get(cwd)
      return entry && entry.expires > now() ? entry.raw : undefined
    },
    read(cwd: string) {
      const currentTime = now()
      const c = cache.get(cwd)
      if (c && c.expires > currentTime) {
        cache.delete(cwd)
        cache.set(cwd, c)
        return c.value
      }
      evictIfNeeded(currentTime)
      const entry: Entry = {
        expires: currentTime + SCOPE_TTL_MS,
        value:
          typeof client.viewList === "function"
            ? client.viewList({ cwd }).then(toScopeFromViewList)
            : client.status({ cwd }).then((status) => {
                entry.raw = status
                return toScope(status)
              }),
      }
      cache.set(cwd, entry)
      void entry.value.catch(() => {
        if (cache.get(cwd)?.value === entry.value) cache.delete(cwd)
      })
      return entry.value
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
