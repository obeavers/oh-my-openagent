import { afterEach, beforeEach, expect, test } from "bun:test"
import { mkdtempSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createAgentToolkit } from "../../../../omo-codex/plugin/components/ulw-loop/src/sdk.js"
import { FakeExtensionAPI } from "../../../test-support/fake-extension-api"
import { registerHostCheckpoint } from "./host-checkpoint"

type Execute = (id: string, args: unknown, signal: unknown, update: unknown, host: unknown) => Promise<unknown>
let cwd = ""
beforeEach(() => {
  cwd = realpathSync(mkdtempSync(join(tmpdir(), "host-checkpoint-")))
})
afterEach(() => {
  rmSync(cwd, { recursive: true, force: true })
})

test("#given the SDK's printTemplate:false mutation form #when the host checkpoint runs #then the goal completes", async () => {
  // given
  const toolkit = createAgentToolkit({ cwd, sessionId: "s1", surface: "omo-senpi" })
  expect((await toolkit.createGoals({ brief: "- alpha goal\n- beta goal" })).ok).toBe(true)
  expect((await toolkit.completeGoals()).ok).toBe(true)
  const goalId = "G001-alpha-goal"
  for (const criterionId of ["C001", "C002", "C003"])
    expect((await toolkit.recordEvidence({ goalId, criterionId, status: "pass", evidence: "proof" })).ok).toBe(true)
  const pi = new FakeExtensionAPI()
  registerHostCheckpoint(pi, cwd, async () => {
    throw new Error("no Atomic intent is assigned")
  })
  const execute = pi.tools.find((tool) => tool.name === "omo_checkpoint_loop")?.execute as Execute
  const host = {
    cwd,
    agentDir: join(cwd, "agent"),
    sessionManager: { getSessionId: () => "s1", getEntries: () => [], getBranch: () => [] },
  }

  // when
  const result = await execute(
    "call-1",
    { goalId, status: "complete", evidence: "proof", printTemplate: false },
    undefined,
    undefined,
    host,
  )

  // then
  expect(result).toMatchObject({ details: { ok: true, result: { goal: { id: goalId, status: "complete" } } } })
})
