import { test, expect } from "bun:test"
import { createCheckoutGate } from "./checkout-gate"
import { mayExitIdle } from "./idle-exit"
test("given a held checkout when waiters contend then FIFO excludes writes and timeout removes only its waiter", async () => {
  const gate = createCheckoutGate(),
    release = await gate("a", 1000),
    order: string[] = []
  const a = gate("a", 1000).then((r) => {
    order.push("a")
    r()
  })
  const expires = gate("a", 0)
  const b = gate("a", 1000).then((r) => {
    order.push("b")
    r()
  })
  ;(await gate("other", 1000))()
  await expect(expires).rejects.toMatchObject({ code: "lock_timeout" })
  expect(order).toEqual([])
  release()
  await Promise.all([a, b])
  expect(order).toEqual(["a", "b"])
})
test("given every combination of activity when evaluating idle exit then only a fully idle daemon exits", () => {
  for (let mask = 0; mask < 32; mask++) {
    expect(
      mayExitIdle({
        connections: mask & 1,
        requests: mask & 2,
        queued: mask & 4,
        inFlight: mask & 8,
        rechecking: !!(mask & 16),
      }),
    ).toBe(mask === 0)
  }
})
