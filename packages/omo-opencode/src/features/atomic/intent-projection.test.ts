import { describe, expect, test } from "bun:test"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { AtomicError } from "@oh-my-opencode/atomic-core"
import type { WorkRecord } from "@oh-my-opencode/boulder-state"
import { createOpenCodeIntentProjection } from "./intent-projection"

function makeWork(planPath: string, intentId?: string): WorkRecord {
  return {
    id: "work-1",
    plan_name: "demo-plan",
    active_plan: planPath,
    status: "active",
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
    session_ids: ["ses_1"],
    ...(intentId === undefined ? {} : { intent_id: intentId }),
  }
}

describe("createOpenCodeIntentProjection", () => {
  test("#given an active boulder work bound to an intent #when projectActiveWorks runs twice #then the plan is projected once idempotently", async () => {
    // given
    const dir = await mkdtemp(join(tmpdir(), "omo-oc-intent-proj-"))
    try {
      const planPath = join(dir, "plan.md")
      await writeFile(planPath, "# Plan\n\nBody.\n", "utf8")
      let writes = 0
      const projector = createOpenCodeIntentProjection({
        cwd: dir,
        client: {
          async intentShow() {
            return {
              id: "DEMO::author::1",
              title: "Ship parity",
              status: "in_progress",
              acceptance: ["Project active plans"],
            }
          },
        },
        activeWorks: () => [makeWork(planPath, "DEMO::author::1")],
        writePlan: async (path, content) => {
          writes += 1
          await writeFile(path, content, "utf8")
        },
      })

      // when
      await projector.projectActiveWorks()
      await projector.projectActiveWorks()

      // then
      expect(writes).toBe(1)
      const content = await readFile(planPath, "utf8")
      expect(content).toContain("DEMO::author::1")
      expect(content).toContain("Ship parity")
      expect(content).toContain("Body.")
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test("#given intentShow raises AtomicError #when projectActiveWorks runs repeatedly #then it warns once per intent and code without throwing", async () => {
    // given
    const warnings: Array<{ intentId: string; code: string }> = []
    const projector = createOpenCodeIntentProjection({
      cwd: "/tmp/nonexistent-repo",
      client: {
        async intentShow() {
          throw new AtomicError("command_failed", { operation: "intent show", sideEffectsPossible: false })
        },
      },
      activeWorks: () => [makeWork("/tmp/nonexistent-repo/plan.md", "DEMO::author::2")],
      warn: (intentId, code) => warnings.push({ intentId, code }),
    })

    // when
    await projector.projectActiveWorks()
    await projector.projectActiveWorks()

    // then
    expect(warnings).toEqual([{ intentId: "DEMO::author::2", code: "command_failed" }])
  })
})
