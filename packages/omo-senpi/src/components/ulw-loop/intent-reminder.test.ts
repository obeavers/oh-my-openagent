import { describe, expect, test } from "bun:test"
import type { IntentProjection } from "@oh-my-opencode/atomic-core"

import { FakeExtensionAPI } from "../../../test-support/fake-extension-api"
import type { ComponentContext } from "../../extension/types"
import { createUlwLoopComponent } from "./index"
import { activeStatus, createLogger, isTransformResult, sessionEventCtx } from "./ulw-loop.test-support"

const projection: IntentProjection = {
  intentId: "PIMO-4",
  revision: "r2",
  status: "in_progress",
  criteria: [{ text: "Facts appear once", done: true }],
  tasks: [
    { text: "Add memory_scope", done: true },
    { text: "Dedupe vault tier", done: false },
  ],
  checklist: { total: 2, completed: 1, remaining: 1, nextTaskLabel: "Dedupe vault tier" },
}

function boundStatus(intentId?: string): string {
  const parsed = JSON.parse(activeStatus()) as { plan: Record<string, unknown> }
  return JSON.stringify({
    ...parsed,
    plan: { ...parsed.plan, ...(intentId === undefined ? {} : { intent_id: intentId }) },
  })
}

async function transformedInput(status: string, atomic: Pick<ComponentContext, "atomicIntentProjection">) {
  const pi = new FakeExtensionAPI()
  const asked: string[] = []
  await createUlwLoopComponent({
    readStatus: async () => ({ code: 0, stdout: status }),
    planExists: () => true,
    footerStatus: { isGoalActive: () => false },
  }).register(pi, {
    logger: createLogger(),
    config: { getFlag: () => false },
    ...(atomic.atomicIntentProjection === undefined
      ? {}
      : {
          atomicIntentProjection: async (id: string) => {
            asked.push(id)
            return atomic.atomicIntentProjection?.(id)
          },
        }),
  })
  const [result] = await pi.dispatch(
    "input",
    { type: "input", text: "continue", source: "user", streamingBehavior: "steer" },
    sessionEventCtx("/repo"),
  )
  return { text: isTransformResult(result) ? result.text : undefined, asked }
}

describe("ulw-loop intent projection", () => {
  test("#given a plan bound to an intent under an active Atomic runtime #when the user steers #then the reminder carries the intent's checklist", async () => {
    const { text, asked } = await transformedInput(boundStatus("PIMO-4"), {
      atomicIntentProjection: async () => projection,
    })

    expect(asked).toEqual(["PIMO-4"])
    expect(text).toContain("<omo-senpi-atomic-intent>")
    expect(text).toContain("PIMO-4")
    expect(text).toContain("1/2")
    expect(text).toContain("Dedupe vault tier")
  })

  test("#given an unbound plan, or no Atomic runtime #when the user steers #then the reminder is the plain ulw-loop steering", async () => {
    const unbound = await transformedInput(boundStatus(), { atomicIntentProjection: async () => projection })
    const noRuntime = await transformedInput(boundStatus("PIMO-4"), {})

    expect(unbound.asked).toEqual([])
    expect(unbound.text).not.toContain("<omo-senpi-atomic-intent>")
    expect(noRuntime.text).toBe(unbound.text)
  })
})
