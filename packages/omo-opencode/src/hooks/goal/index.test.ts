import { describe, expect, test } from "bun:test"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { PluginInput } from "@opencode-ai/plugin"
import { createGoalHook } from "./index"

function makePluginInput(): PluginInput {
  return {
    directory: mkdtempSync(join(tmpdir(), "goal-hook-")),
    client: {
      session: {
        messages: {
          create: async () => ({ id: "msg-1" }),
        },
      },
    },
  } as unknown as PluginInput
}

describe("createGoalHook", () => {
  test("setGoal and getGoal round trip", () => {
    const ctx = makePluginInput()
    const hook = createGoalHook(ctx, { projectDir: ctx.directory })

    const goal = hook.setGoal("s1", "Ship it")

    expect(goal.objective).toBe("Ship it")
    expect(hook.getGoal("s1")?.objective).toBe("Ship it")
  })

  test("clearGoal removes goal", () => {
    const ctx = makePluginInput()
    const hook = createGoalHook(ctx, { projectDir: ctx.directory })
    hook.setGoal("s1", "Ship it")

    hook.clearGoal("s1")

    expect(hook.getGoal("s1")).toBeNull()
  })

  test("session.deleted clears goal", async () => {
    const ctx = makePluginInput()
    const hook = createGoalHook(ctx, { projectDir: ctx.directory })
    hook.setGoal("s1", "Ship it")

    await hook.event({ event: { type: "session.deleted", properties: { sessionID: "s1" } } })

    expect(hook.getGoal("s1")).toBeNull()
  })

  test("session.idle injects continuation for active goal", async () => {
    const ctx = makePluginInput()
    const hook = createGoalHook(ctx, { projectDir: ctx.directory })
    hook.setGoal("s1", "Ship it")

    await hook.event({ event: { type: "session.idle", properties: { sessionID: "s1" } } })

    // No crash; injection is best-effort.
    expect(hook.getGoal("s1")?.status).toBe("active")
  })

  test("session.idle skips paused goal", async () => {
    const ctx = makePluginInput()
    const hook = createGoalHook(ctx, { projectDir: ctx.directory })
    hook.setGoal("s1", "Ship it")
    hook.pauseGoal("s1")

    await hook.event({ event: { type: "session.idle", properties: { sessionID: "s1" } } })

    expect(hook.getGoal("s1")?.status).toBe("paused")
  })

  test("event without sessionID is ignored", async () => {
    const ctx = makePluginInput()
    const hook = createGoalHook(ctx, { projectDir: ctx.directory })
    hook.setGoal("s1", "Ship it")

    await hook.event({ event: { type: "session.idle", properties: {} } })

    expect(hook.getGoal("s1")?.status).toBe("active")
  })

  test("#given kickoffIntent option #when setGoal starts a goal #then kickoffIntent runs and persists intent_id without clobbering replaced goals", async () => {
    // given
    const ctx = makePluginInput()
    const calls: Array<{ sessionID: string; title: string }> = []
    let resolveFirst: ((value: string | undefined) => void) | undefined
    const hook = createGoalHook(ctx, {
      projectDir: ctx.directory,
      kickoffIntent: (sessionID, title) => {
        calls.push({ sessionID, title })
        if (title === "First goal") {
          return new Promise<string | undefined>((resolve) => {
            resolveFirst = resolve
          })
        }
        return Promise.resolve("urn:atomic:intent:01SECOND")
      },
    })

    // when
    hook.setGoal("s1", "First goal")
    hook.setGoal("s1", "Second goal")
    await Promise.resolve()
    await Promise.resolve()
    resolveFirst?.("urn:atomic:intent:01FIRST")
    await Promise.resolve()
    await Promise.resolve()

    // then
    expect(calls).toEqual([
      { sessionID: "s1", title: "First goal" },
      { sessionID: "s1", title: "Second goal" },
    ])
    expect(hook.getGoal("s1")?.objective).toBe("Second goal")
    expect(hook.getGoal("s1")?.intent_id).toBe("urn:atomic:intent:01SECOND")
  })
})
