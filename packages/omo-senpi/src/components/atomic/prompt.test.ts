import { expect, test } from "bun:test"
import { buildAtomicWorkflowCue } from "@oh-my-opencode/atomic-core"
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

test("#given a static Atomic workflow cue #when before_agent_start fires #then it appends the cue once without duplicating or mutating on later turns", async () => {
  // given
  const systemPrompt = "System prefix\nStable system instructions."
  const workflowCue = buildAtomicWorkflowCue({
    harness: "senpi",
    view: "dev",
    readOnlyTools: ["atomic_vcs", "atomic_query"],
    mutatingTools: ["atomic_intent", "atomic_workspace"],
    workspaceActive: true,
    gitDisplaced: true,
  })
  const handler = createAtomicPromptHandler({
    session: () => "session",
    lookup: async (reference) => ({ reference, stale: false, selectedMemoryIds: [] }),
    workflowCue,
  })

  // when
  const first = await handler({ trigger: "prompt", systemPrompt, prompt: "first" }, {})
  const second = await handler(
    { trigger: "prompt", systemPrompt: first?.systemPrompt ?? systemPrompt, prompt: "second" },
    {},
  )

  // then
  expect(first?.systemPrompt).toBe(`${systemPrompt}\n\n${workflowCue}`)
  expect(first?.systemPrompt).toContain('<atomic-workflow harness="senpi" view="dev">')
  expect(second).not.toHaveProperty("systemPrompt")
  expect(second?.message?.content).toContain("second")
})
