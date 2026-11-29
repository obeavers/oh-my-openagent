import { createAtomicRecordingCoordinator, type RecordingOptions } from "./recording"
import { ATOMIC_LANE_DRAIN_MS } from "./recording-budgets"
import type { AtomicRecordingPort } from "./recording-port"
export function createLocalRecordingPort(
  options: RecordingOptions & { readonly repository: string },
): AtomicRecordingPort {
  const engine = createAtomicRecordingCoordinator(options)
  return {
    record: engine.record,
    flush: (key, budget) =>
      engine.flushReceipt({ ...key, repository: options.repository }, budget.timeoutMs, budget.signal),
    async close(budget) {
      await engine.drain(Math.min(budget.timeoutMs, ATOMIC_LANE_DRAIN_MS))
    },
  }
}
