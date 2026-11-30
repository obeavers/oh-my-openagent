import { afterEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

import { getBoulderFilePath } from "./path"
import { readBoulderState } from "./read-state"
import { createBoulderState, writeBoulderState } from "./write-state"

describe("boulder write-state intent mirror", () => {
  const dirs: string[] = []

  const makeDir = (): string => {
    const dir = mkdtempSync(join(tmpdir(), "boulder-write-state-"))
    dirs.push(dir)
    return dir
  }

  afterEach(() => {
    for (const dir of dirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("createBoulderState mirrors intent_id onto top-level state and active work", () => {
    // given
    const planPath = ".omo/plans/intent-mirror.md"

    // when
    const state = createBoulderState(planPath, "senpi:sess-1", "atlas", undefined, "intent-42")

    // then
    expect(state.intent_id).toBe("intent-42")
    const activeWork = state.active_work_id ? state.works?.[state.active_work_id] : undefined
    expect(activeWork?.intent_id).toBe("intent-42")
  })

  test("createBoulderState omits intent_id when none is provided", () => {
    // given
    const planPath = ".omo/plans/no-intent.md"

    // when
    const state = createBoulderState(planPath, "senpi:sess-1", "atlas")

    // then
    expect(state.intent_id).toBeUndefined()
    const activeWork = state.active_work_id ? state.works?.[state.active_work_id] : undefined
    expect(activeWork?.intent_id).toBeUndefined()
  })

  test("writeBoulderState propagates top-level intent_id updates and clears into the active work", () => {
    // given
    const dir = makeDir()
    const initial = createBoulderState(".omo/plans/sync-intent.md", "senpi:sess-1", "atlas", undefined, "intent-1")
    expect(writeBoulderState(dir, initial)).toBe(true)

    // when
    const updated = { ...initial, intent_id: "intent-2" }
    expect(writeBoulderState(dir, updated)).toBe(true)
    const afterUpdate = readBoulderState(dir)

    const cleared = { ...updated, intent_id: undefined }
    expect(writeBoulderState(dir, cleared)).toBe(true)
    const afterClear = readBoulderState(dir)

    // then
    const updatedWorkId = afterUpdate?.active_work_id
    expect(afterUpdate?.intent_id).toBe("intent-2")
    expect(updatedWorkId ? afterUpdate?.works?.[updatedWorkId]?.intent_id : undefined).toBe("intent-2")

    const clearedWorkId = afterClear?.active_work_id
    expect(afterClear?.intent_id).toBeUndefined()
    expect(clearedWorkId ? afterClear?.works?.[clearedWorkId]?.intent_id : undefined).toBeUndefined()
  })

  test("writeBoulderState preserves active work intent_id when top-level intent_id is omitted", () => {
    // given
    const dir = makeDir()
    const startedAt = new Date().toISOString()

    // when
    expect(
      writeBoulderState(dir, {
        schema_version: 2,
        active_work_id: "work-only-intent",
        active_plan: ".omo/plans/work-only.md",
        plan_name: "work-only",
        status: "active",
        started_at: startedAt,
        session_ids: ["opencode:ses_1"],
        works: {
          "work-only-intent": {
            work_id: "work-only-intent",
            active_plan: ".omo/plans/work-only.md",
            plan_name: "work-only",
            status: "active",
            started_at: startedAt,
            session_ids: ["opencode:ses_1"],
            intent_id: "PROJ::atlas::1",
          },
        },
      }),
    ).toBe(true)
    const reloaded = readBoulderState(dir)

    // then
    expect(reloaded?.intent_id).toBe("PROJ::atlas::1")
    expect(reloaded?.works?.["work-only-intent"]?.intent_id).toBe("PROJ::atlas::1")
  })

  test("writeBoulderState writes atomically without leaving temp files and preserves previous state on failure", () => {
    // given
    const dir = makeDir()
    const initial = createBoulderState(".omo/plans/atomic.md", "senpi:sess-1", "atlas", undefined, "intent-keep")
    expect(writeBoulderState(dir, initial)).toBe(true)

    // when
    const boulderPath = getBoulderFilePath(dir)
    const boulderDir = dirname(boulderPath)
    const entriesAfterGoodWrite = readdirSync(boulderDir)

    // Force a rename failure by placing a directory at the boulder file path in a separate temp dir
    const badDir = makeDir()
    const badTarget = getBoulderFilePath(badDir)
    mkdirSync(badTarget, { recursive: true })
    const failedWrite = writeBoulderState(badDir, initial)
    const badEntries = readdirSync(dirname(badTarget))

    // then
    expect(entriesAfterGoodWrite.some((name) => name.endsWith(".tmp"))).toBe(false)
    expect(readBoulderState(dir)?.intent_id).toBe("intent-keep")
    expect(failedWrite).toBe(false)
    expect(badEntries.some((name) => name.endsWith(".tmp"))).toBe(false)
  })
})
