import { expect, test } from "bun:test"
import { unsafeTestValue } from "../../../../../test-support/unsafe-test-value"
import { createOpenCodeSidebarStatus } from "./completion"

const binding = { directory: "/repo", sessionId: "ses_main" }
const status = unsafeTestValue<Awaited<ReturnType<Parameters<typeof createOpenCodeSidebarStatus>[0]>>>({
  sessionId: "ses_main",
  intent: "01INTENT",
})

test("#given streaming flushes and heartbeats #when the mirror asks repeatedly #then the store and CLI are read once per TTL window", async () => {
  // given
  let clock = 0
  let reads = 0
  const sidebar = createOpenCodeSidebarStatus(
    async () => {
      reads += 1
      return status
    },
    { ttlMs: 5000, timeoutMs: 1500, now: () => clock },
  )

  // when
  const burst = await Promise.all([sidebar(binding), sidebar(binding), sidebar(binding)])
  clock = 4999
  const cached = await sidebar(binding)
  clock = 5000
  const refreshed = await sidebar(binding)

  // then
  expect(burst).toEqual([status, status, status])
  expect(cached).toBe(status)
  expect(refreshed).toBe(status)
  expect(reads).toBe(2)
})

test("#given a stalled store scan #when the mirror flushes #then it gets the last known status within the timeout and no second read starts", async () => {
  // given
  let reads = 0
  const sidebar = createOpenCodeSidebarStatus(
    () => {
      reads += 1
      return new Promise(() => undefined)
    },
    { ttlMs: 5000, timeoutMs: 20 },
  )

  // when
  const first = await sidebar(binding)
  const second = await sidebar(binding)

  // then
  expect(first).toBeUndefined()
  expect(second).toBeUndefined()
  expect(reads).toBe(1)
})
