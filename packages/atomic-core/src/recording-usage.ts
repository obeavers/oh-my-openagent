export type AtomicTurnUsage = {
  readonly input?: number
  readonly output?: number
  readonly reasoning?: number
  readonly cacheRead?: number
  readonly cacheWrite?: number
  readonly costUsd?: number
  readonly finishReason?: string
}

type Totals = {
  input: number
  output: number
  reasoning: number
  cacheRead: number
  cacheWrite: number
  costUsd: number
}

function count(value: number | undefined): number {
  return value !== undefined && Number.isFinite(value) && value > 0 ? value : 0
}

/** Harnesses resend per-message usage snapshots, so `record` replaces a message's entry rather than adding to it. */
export function createAtomicUsageLedger() {
  const messages = new Map<string, AtomicTurnUsage>()
  return {
    record(messageId: string, usage: AtomicTurnUsage) {
      messages.set(messageId, usage)
    },
    /** Field names Atomic 0.22.1 `agent hooks <agent> stop` turns into the change's provenance. */
    stopFields(): Record<string, number | string> {
      const totals: Totals = { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0 }
      let finishReason: string | undefined
      for (const usage of messages.values()) {
        totals.input += count(usage.input)
        totals.output += count(usage.output)
        totals.reasoning += count(usage.reasoning)
        totals.cacheRead += count(usage.cacheRead)
        totals.cacheWrite += count(usage.cacheWrite)
        totals.costUsd += count(usage.costUsd)
        if (usage.finishReason) finishReason = usage.finishReason
      }
      if (totals.input + totals.output === 0) return {}
      return {
        input_tokens: totals.input,
        output_tokens: totals.output,
        reasoning_tokens: totals.reasoning,
        cache_read_tokens: totals.cacheRead,
        cache_write_tokens: totals.cacheWrite,
        step_count: messages.size,
        ...(totals.costUsd > 0 ? { cost_usd: totals.costUsd } : {}),
        ...(finishReason === undefined ? {} : { finish_reason: finishReason }),
      }
    },
    clear() {
      messages.clear()
    },
  }
}

export type AtomicUsageLedger = ReturnType<typeof createAtomicUsageLedger>
