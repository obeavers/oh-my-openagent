import { expect, test } from "bun:test"
import { createAtomicPromptHandler } from "./prompt"

test("returns varying custom messages without rewriting the Senpi system prompt", async () => {
  // given
  const systemPrompt = "System prefix\nStable system instructions."
  const legacy = `${systemPrompt}\n\n<!-- omo-atomic:start -->\nold reference\n<!-- omo-atomic:end -->`
  const handler = createAtomicPromptHandler({
    session: () => "session",
    lookup: async (reference) => ({ reference, stale: reference === "second", selectedMemoryIds: [] }),
  })
  // when
  const first = await handler({ trigger: "prompt", systemPrompt: legacy, prompt: "first" }, {})
  const second = await handler({ trigger: "prompt", systemPrompt, prompt: "second" }, {})
  const preview = await handler({ trigger: "prompt", systemPrompt, prompt: "preview", preview: true }, {})
  // then
  expect(first?.systemPrompt).toBe(systemPrompt)
  expect(second).not.toHaveProperty("systemPrompt")
  expect(first?.message).toMatchObject({ customType: "omo-atomic:vault-context", display: false })
  expect(first?.message?.content).toContain("first")
  expect(second?.message?.content).toContain("second")
  expect(second?.message?.content).toContain('stale="true"')
  expect(preview).toBeUndefined()
})
