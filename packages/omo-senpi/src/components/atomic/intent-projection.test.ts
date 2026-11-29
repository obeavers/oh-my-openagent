import { describe, expect, test } from "bun:test"
import { AtomicError, type AtomicIntentDocument } from "@oh-my-opencode/atomic-core"
import type { BoulderWorkState } from "@oh-my-opencode/boulder-state"

import { FakeExtensionAPI } from "../../../test-support/fake-extension-api"
import type { ComponentContext } from "../../extension/types"
import { registerIntentProjection } from "./intent-projection"

const CWD = "/repo"
const PLAN = "/repo/.omo/plans/scoped-memory.md"
const sessionCtx = (cwd = CWD) => ({
  cwd,
  agentDir: "/agent",
  sessionManager: { getSessionId: () => "s1", getEntries: () => [], getBranch: () => [] },
})

function work(intentId?: string): BoulderWorkState {
  return {
    ...(intentId === undefined ? {} : { intent_id: intentId }),
    work_id: "w1",
    active_plan: PLAN,
    plan_name: "scoped-memory",
    status: "active",
    started_at: "t0",
    session_ids: ["senpi:s1"],
  }
}

function intent(revision: string, taskStatus: string): AtomicIntentDocument {
  return {
    "@id": "urn:atomic:intent:01M8KGPQ20AV4NDERYBF3E2S8E",
    "@type": "Intent",
    status: "in_progress",
    revision_hash: revision,
    hasAcceptanceCriterion: [{ text: "Facts appear once", acStatus: "unmet" }],
    hasTask: [{ text: "Dedupe vault tier", taskStatus }],
  }
}

function harness(works: readonly BoulderWorkState[], documents: AtomicIntentDocument[]) {
  const pi = new FakeExtensionAPI()
  const warnings: unknown[] = []
  const ctx = {
    logger: { info: () => {}, warn: (...args: unknown[]) => warnings.push(args), error: () => {}, debug: () => {} },
    config: { getFlag: () => false },
  } as unknown as ComponentContext
  const files = new Map<string, string>([[PLAN, "# Plan\n\n## TODOs\n\n- [ ] 1. Hand-written task\n"]])
  const writes: string[] = []
  const shows: string[] = []
  registerIntentProjection(pi, ctx, {
    cwd: CWD,
    client: {
      intentShow: async ({ id }) => {
        shows.push(id)
        const document = documents.shift()
        if (document === undefined)
          throw new AtomicError("command_failed", { operation: "intent show", sideEffectsPossible: false })
        return document
      },
    },
    activeWorks: () => [...works],
    readPlan: async (path) => {
      const content = files.get(path)
      if (content === undefined) throw Object.assign(new Error("missing"), { code: "ENOENT" })
      return content
    },
    writePlan: async (path, content) => {
      writes.push(content)
      files.set(path, content)
    },
  })
  return { pi, ctx, files, writes, shows, warnings }
}

describe("Boulder intent projection", () => {
  test("#given work bound to an intent #when the session starts and settles at one revision then another #then the plan carries one projection block rewritten only on the new revision", async () => {
    const { pi, files, writes, shows } = harness(
      [work("PIMO-4")],
      [intent("r1", "open"), intent("r1", "open"), intent("r2", "done")],
    )

    await pi.dispatch("session_start", { type: "session_start" }, sessionCtx())
    await pi.dispatch("agent_settled", { type: "agent_settled" }, sessionCtx())
    await pi.dispatch("agent_settled", { type: "agent_settled" }, sessionCtx())

    expect(shows).toEqual(["PIMO-4", "PIMO-4", "PIMO-4"])
    expect(writes).toHaveLength(2)
    const plan = files.get(PLAN) ?? ""
    expect(plan.startsWith("# Plan\n\n## TODOs\n\n- [ ] 1. Hand-written task\n")).toBe(true)
    expect(plan).toContain("<!-- atomic-intent-projection: PIMO-4 revision=r2 -->")
    expect(plan).toContain("- [x] Dedupe vault tier")
    expect(plan.split("<!-- /atomic-intent-projection -->")).toHaveLength(2)
  })

  test("#given unbound work or a session elsewhere #when sessions start #then no intent is read and nothing is written", async () => {
    const { pi, writes, shows } = harness([work()], [intent("r1", "open")])

    await pi.dispatch("session_start", { type: "session_start" }, sessionCtx())
    await pi.dispatch("session_start", { type: "session_start" }, sessionCtx("/elsewhere"))

    expect(shows).toEqual([])
    expect(writes).toEqual([])
  })

  test("#given an intent the vault cannot show #when projected #then the plan is left alone and the failure is warned once", async () => {
    const { pi, ctx, writes, warnings } = harness([work("PIMO-4")], [])

    await pi.dispatch("session_start", { type: "session_start" }, sessionCtx())
    await pi.dispatch("agent_settled", { type: "agent_settled" }, sessionCtx())
    const direct = await ctx.atomicIntentProjection?.("PIMO-4")

    expect(direct).toBeUndefined()
    expect(writes).toEqual([])
    expect(warnings).toHaveLength(1)
  })
})
