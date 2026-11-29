import { AtomicError } from "@oh-my-opencode/atomic-core"
export function createCheckoutGate(waitLimitMs = 5000) {
  const lanes = new Map<string, Set<() => void>>()
  return function acquire(checkout: string, timeoutMs: number, signal?: AbortSignal): Promise<() => void> {
    let lane = lanes.get(checkout)
    const release = () => {
      const next = lane?.values().next().value
      if (next) {
        lane?.delete(next)
        next()
      } else lanes.delete(checkout)
    }
    if (signal?.aborted)
      return Promise.reject(new AtomicError("cancelled", { operation: "checkout gate", sideEffectsPossible: false }))
    if (!lane) {
      lane = new Set()
      lanes.set(checkout, lane)
      return Promise.resolve(release)
    }
    const queue = lane
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer)
        signal?.removeEventListener("abort", abort)
        queue.delete(grant)
      }
      const abort = () => {
        cleanup()
        reject(
          new AtomicError(signal?.aborted ? "cancelled" : "lock_timeout", {
            operation: "checkout gate",
            sideEffectsPossible: false,
          }),
        )
      }
      const grant = () => {
        cleanup()
        resolve(release)
      }
      const timer = setTimeout(abort, Math.min(waitLimitMs, timeoutMs))
      signal?.addEventListener("abort", abort, { once: true })
      queue.add(grant)
    })
  }
}
