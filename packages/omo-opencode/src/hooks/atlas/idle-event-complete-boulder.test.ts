import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { randomUUID } from "node:crypto"
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { AtomicCompletionBlocked } from "@oh-my-opencode/atomic-core"
import { clearBoulderState, readBoulderState, writeBoulderState } from "../../features/boulder-state"
import { unsafeTestValue } from "../../../../../test-support/unsafe-test-value"

const { createAtlasHook } = await import("./index")

describe("atlas hook idle-event complete boulder", () => {
  let testDirectory = ""

  beforeEach(() => {
    testDirectory = join(tmpdir(), `atlas-idle-complete-${randomUUID()}`)
    if (!existsSync(testDirectory)) {
      mkdirSync(testDirectory, { recursive: true })
    }
    clearBoulderState(testDirectory)
  })

  afterEach(() => {
    clearBoulderState(testDirectory)
    if (existsSync(testDirectory)) {
      rmSync(testDirectory, { recursive: true, force: true })
    }
  })

  it.each([false, true])("closes checked work only when Atomic does not refuse (blocked=%s)", async (blocked) => {
    // given
    const sessionID = "ses_complete"
    const intent = "PROJ::atlas-qa::1"
    const startedAt = new Date(Date.now() - 10_000).toISOString()
    const planPath = join(testDirectory, "complete-plan.md")
    writeFileSync(planPath, "# Plan\n\n## TODOs\n- [x] 1. Done\n", "utf-8")
    writeBoulderState(testDirectory, {
      schema_version: 2,
      active_work_id: "work-complete",
      active_plan: planPath,
      status: "active",
      started_at: startedAt,
      session_ids: [sessionID],
      plan_name: "complete-plan",
      works: {
        "work-complete": {
          work_id: "work-complete",
          active_plan: planPath,
          plan_name: "complete-plan",
          started_at: startedAt,
          session_ids: [sessionID],
          status: "active",
          ...(blocked ? { intent_id: intent } : {}),
        },
      },
    })

    const hook = createAtlasHook(
      unsafeTestValue<Parameters<typeof createAtlasHook>[0]>({
        directory: testDirectory,
        client: {
          session: {
            get: async () => ({ data: { id: sessionID } }),
            messages: async () => ({ data: [] }),
            prompt: async () => ({ data: {} }),
            promptAsync: async () => ({ data: {} }),
          },
        },
      }),
      blocked
        ? {
            directory: testDirectory,
            completeAtomic: async (bound) => {
              expect(bound).toBe(intent)
              throw new AtomicCompletionBlocked({
                intent,
                revision: "1".repeat(64),
                overridden: false,
                blockers: [{ id: "atomic-workspace", phase: "stopped", next: "Promote this workspace." }],
              })
            },
          }
        : undefined,
    )

    // when
    await hook.handler({
      event: {
        type: "session.idle",
        properties: { sessionID },
      },
    })

    // then
    const work = readBoulderState(testDirectory)?.works?.["work-complete"]
    if (blocked) {
      expect(work?.status).toBe("active")
      expect(work?.ended_at).toBeUndefined()
      return
    }
    expect(work?.status).toBe("completed")
    expect(work?.ended_at).toBeString()
    expect((work?.elapsed_ms ?? 0) > 0).toBe(true)
  })
})
