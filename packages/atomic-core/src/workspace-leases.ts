import type { AtomicClient } from "./client"
import { workspaceCommands } from "./client-workspace"
import { lifecycleMatches } from "./workspace-lifecycle"
import { workspaceError } from "./workspace-paths"
import type { WorkspaceStore } from "./workspace-store"

export function workspaceLeases(options: {
  readonly client: AtomicClient
  readonly store: WorkspaceStore
  readonly run: (operation: () => Promise<void>) => Promise<void>
  readonly warn: (message: string) => void
}) {
  const { client, store, run, warn } = options
  const timers = new Map<string, ReturnType<typeof setTimeout>>()
  let closed = false

  function cancel(id: string) {
    const timer = timers.get(id)
    if (timer !== undefined) clearTimeout(timer)
    timers.delete(id)
  }

  function schedule(id: string, leaseSeconds: number) {
    if (closed || timers.has(id)) return
    const timer = setTimeout(
      () => {
        void run(async () => {
          if (closed || timers.get(id) !== timer) return
          const descriptor = await store.load(id)
          if (descriptor.phase !== "running" || descriptor.lifecycle_run_id === undefined) {
            cancel(id)
            return
          }
          try {
            const run = await client[workspaceCommands].lifecycleRenew({
              cwd: descriptor.repository_root,
              run: descriptor.lifecycle_run_id,
              ttlSeconds: leaseSeconds,
            })
            if (!lifecycleMatches(run, descriptor)) {
              throw workspaceError("ownership_mismatch", "renew", "Unexpected lifecycle receipt.")
            }
          } catch (error) {
            await store.save({ ...descriptor, phase: "retained", retained_reason: "lease_renewal_lost" })
            throw error
          }
        }).then(
          () => {
            if (timers.get(id) === timer) {
              timers.delete(id)
              schedule(id, leaseSeconds)
            }
          },
          (error: unknown) => {
            cancel(id)
            warn(`Atomic workspace ${id} lease renewal failed: ${String(error)}`)
          },
        )
      },
      Math.min(60_000, (leaseSeconds * 1000) / 3),
    )
    timer.unref()
    timers.set(id, timer)
  }

  return {
    cancel,
    schedule,
    close() {
      closed = true
      for (const id of timers.keys()) cancel(id)
    },
  }
}
