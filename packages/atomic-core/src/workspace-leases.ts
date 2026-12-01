import type { AtomicClient } from "./client"
import { workspaceCommands } from "./client-workspace"
import { AtomicError } from "./errors"
import { lifecycleMatches } from "./workspace-lifecycle"
import { workspaceError } from "./workspace-paths"
import type { WorkspaceStore } from "./workspace-store"

const DEFAULT_MAX_TRANSIENT_RETRIES = 5
const DEFAULT_RETRY_BASE_MS = 500
const TRANSIENT_DIAGNOSTIC = /\b(?:busy|locked|lock_timeout|timeout|temporarily unavailable)\b/i

export type LeaseTimerHandle = ReturnType<typeof setTimeout> | { readonly unref?: () => void }
type TimerHandle = LeaseTimerHandle

type LeaseEntry = {
  timer?: TimerHandle
  readonly leaseSeconds: number
  lastRenewedAt: number
  failures: number
}

function isTransientLeaseError(error: unknown): boolean {
  if (error instanceof AtomicError) {
    if (error.retryable || error.code === "operation_indeterminate") return true
    if (error.code === "command_failed") {
      return TRANSIENT_DIAGNOSTIC.test(error.diagnostic ?? error.message)
    }
    return false
  }
  return true
}

export function workspaceLeases(options: {
  readonly client: AtomicClient
  readonly store: WorkspaceStore
  readonly run: (operation: () => Promise<void>) => Promise<void>
  readonly warn: (message: string) => void
  readonly now?: () => number
  readonly setTimer?: (callback: () => void, ms: number) => TimerHandle
  readonly clearTimer?: (handle: TimerHandle) => void
  readonly maxTransientRetries?: number
  readonly retryBaseMs?: number
}) {
  const { client, store, run, warn } = options
  const now = options.now ?? (() => Date.now())
  const setTimer = options.setTimer ?? ((callback, ms) => setTimeout(callback, ms))
  const clearTimer = options.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>))
  const maxTransientRetries = options.maxTransientRetries ?? DEFAULT_MAX_TRANSIENT_RETRIES
  const retryBaseMs = options.retryBaseMs ?? DEFAULT_RETRY_BASE_MS
  const leases = new Map<string, LeaseEntry>()
  let disposed = false

  function cancel(id: string) {
    const entry = leases.get(id)
    if (entry?.timer !== undefined) clearTimer(entry.timer)
    leases.delete(id)
  }

  function dispose(): void {
    disposed = true
    for (const id of [...leases.keys()]) cancel(id)
  }

  function arm(id: string, entry: LeaseEntry, delayMs: number) {
    if (disposed || leases.get(id) !== entry) return
    const timer = setTimer(() => {
      if (disposed || leases.get(id) !== entry || entry.timer !== timer) return
      let stopped = false
      void run(async () => {
        if (disposed || leases.get(id) !== entry || entry.timer !== timer) return
        const descriptor = await store.load(id)
        if (descriptor.phase !== "running" || descriptor.lifecycle_run_id === undefined) {
          stopped = true
          cancel(id)
          return
        }
        try {
          const receipt = await client[workspaceCommands].lifecycleRenew({
            cwd: descriptor.repository_root,
            run: descriptor.lifecycle_run_id,
            ttlSeconds: entry.leaseSeconds,
          })
          if (!lifecycleMatches(receipt, descriptor)) {
            throw workspaceError("ownership_mismatch", "renew", "Unexpected lifecycle receipt.")
          }
        } catch (error) {
          const remainingMs = entry.lastRenewedAt + entry.leaseSeconds * 1000 - now()
          const willRetry =
            !disposed && isTransientLeaseError(error) && entry.failures + 1 <= maxTransientRetries && remainingMs > 0
          if (!willRetry) {
            await store.save({ ...descriptor, phase: "retained", retained_reason: "lease_renewal_lost" })
          }
          throw error
        }
      }).then(
        () => {
          if (stopped || disposed || leases.get(id) !== entry || entry.timer !== timer) return
          entry.failures = 0
          entry.lastRenewedAt = now()
          arm(id, entry, Math.min(60_000, (entry.leaseSeconds * 1000) / 3))
        },
        (error: unknown) => {
          if (disposed || leases.get(id) !== entry || entry.timer !== timer) return
          const remainingMs = entry.lastRenewedAt + entry.leaseSeconds * 1000 - now()
          const nextFailures = entry.failures + 1
          if (isTransientLeaseError(error) && nextFailures <= maxTransientRetries && remainingMs > 0) {
            entry.failures = nextFailures
            const backoffMs = Math.min(retryBaseMs * 2 ** (nextFailures - 1), Math.max(1, Math.floor(remainingMs / 2)))
            warn(
              `Atomic workspace ${id} transient lease renewal error (attempt ${nextFailures}/${maxTransientRetries}), retrying in ${backoffMs}ms: ${String(error)}`,
            )
            arm(id, entry, backoffMs)
            return
          }
          cancel(id)
          warn(`Atomic workspace ${id} lease renewal failed: ${String(error)}`)
        },
      )
    }, delayMs)
    if (typeof timer === "object" && timer !== null && "unref" in timer && typeof timer.unref === "function") {
      timer.unref()
    }
    entry.timer = timer
  }

  function schedule(id: string, leaseSeconds: number) {
    if (disposed || leases.has(id)) return
    const entry: LeaseEntry = { leaseSeconds, lastRenewedAt: now(), failures: 0 }
    leases.set(id, entry)
    arm(id, entry, Math.min(60_000, (leaseSeconds * 1000) / 3))
  }

  return {
    cancel,
    schedule,
    close: dispose,
    dispose,
  }
}
