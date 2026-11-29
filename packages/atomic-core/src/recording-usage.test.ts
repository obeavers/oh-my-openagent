import { expect, test } from "bun:test"

import { createAtomicUsageLedger } from "./recording-usage"

test("sums the latest snapshot per message into Atomic stop fields", () => {
  // given
  const ledger = createAtomicUsageLedger()
  ledger.record("a", { input: 10, output: 1 })
  ledger.record("a", {
    input: 100,
    output: 20,
    reasoning: 5,
    cacheRead: 400,
    cacheWrite: 7,
    costUsd: 0.01,
    finishReason: "tool-calls",
  })
  ledger.record("b", { input: 50, output: 30, costUsd: 0.02, finishReason: "stop" })
  // when
  const fields = ledger.stopFields()
  // then
  expect(fields).toEqual({
    input_tokens: 150,
    output_tokens: 50,
    reasoning_tokens: 5,
    cache_read_tokens: 400,
    cache_write_tokens: 7,
    step_count: 2,
    cost_usd: 0.03,
    finish_reason: "stop",
  })
})

test("omits every field when no message reported usable token counts", () => {
  // given
  const ledger = createAtomicUsageLedger()
  ledger.record("a", { input: Number.NaN, output: -4, costUsd: Number.POSITIVE_INFINITY })
  ledger.record("b", {})
  // when / then
  expect(ledger.stopFields()).toEqual({})
})

test("drops cost when the harness reported none, and clear starts a new turn", () => {
  // given
  const ledger = createAtomicUsageLedger()
  ledger.record("a", { input: 3, output: 2 })
  // when
  const first = ledger.stopFields()
  ledger.clear()
  // then
  expect(first).not.toHaveProperty("cost_usd")
  expect(ledger.stopFields()).toEqual({})
})
