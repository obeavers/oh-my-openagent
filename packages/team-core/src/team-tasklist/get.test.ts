/// <reference types="bun-types" />

import { expect, test } from "bun:test"

import { createTask } from "./store"
import { createTaskInput, createTasklistFixture } from "./test-support"
import { getTask } from "./get"

test.each([undefined, "deliverable"])(
  "#given team task intent %s #when loaded #then its assignment survives",
  async (intentId) => {
    // given
    const fixture = await createTasklistFixture()

    try {
      const createdTask = await createTask(
        fixture.teamRunId,
        { ...createTaskInput({ subject: "persisted task" }), ...(intentId ? { intent_id: intentId } : {}) },
        fixture.config,
      )

      // when
      const loadedTask = await getTask(fixture.teamRunId, createdTask.id, fixture.config)

      // then
      expect(loadedTask.intent_id).toBe(intentId)
      expect(Object.hasOwn(loadedTask, "intent_id")).toBe(intentId !== undefined)
      expect(loadedTask).toEqual(createdTask)
    } finally {
      await fixture.cleanup()
    }
  },
)

test("getTask throws when the task file is missing", async () => {
  // given
  const fixture = await createTasklistFixture()

  try {
    // when
    const loadedTask = getTask(fixture.teamRunId, "999", fixture.config)

    // then
    await expect(loadedTask).rejects.toBeInstanceOf(Error)
  } finally {
    await fixture.cleanup()
  }
})

test("#given traversal task id #when loading a task #then it rejects before reading outside the task directory", async () => {
  // given
  const fixture = await createTasklistFixture()

  try {
    // when
    const loadedTask = getTask(fixture.teamRunId, "../escape", fixture.config)

    // then
    await expect(loadedTask).rejects.toThrow("team path escapes base directory")
  } finally {
    await fixture.cleanup()
  }
})
