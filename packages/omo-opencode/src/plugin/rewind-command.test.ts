import { expect, test } from "bun:test"
import { unsafeTestValue } from "../../../../test-support/unsafe-test-value"
import type { CreatedHooks } from "../create-hooks"
import { createCommandExecuteBeforeHandler } from "./command-execute-before"

const input = { command: "rewind", sessionID: "ses_user", arguments: "" }

test("#given Atomic is active #when /rewind runs #then the guarded undo runs for that session and its result reaches the prompt", async () => {
  // given
  const sessions: string[] = []
  const result = JSON.stringify({ kind: "refused", reason: "foreign_op_above", foreign: { id: "FOREIGNOP" } })
  const handler = createCommandExecuteBeforeHandler({
    directory: "/synthetic/project",
    hooks: unsafeTestValue<CreatedHooks>({}),
    rewind: async (sessionID) => {
      sessions.push(sessionID)
      return result
    },
  })
  const output: { parts: { type: string; text?: string; synthetic?: boolean }[] } = { parts: [] }

  // when
  await handler(input, output)

  // then
  expect(sessions).toEqual(["ses_user"])
  expect(output.parts).toHaveLength(1)
  expect(output.parts[0]).toMatchObject({ type: "text", synthetic: true })
  expect(output.parts[0]?.text).toContain(result)
})

test("#given Atomic is disabled #when /rewind is typed #then no undo runs and nothing is added", async () => {
  // given
  const handler = createCommandExecuteBeforeHandler({
    directory: "/synthetic/project",
    hooks: unsafeTestValue<CreatedHooks>({}),
  })
  const output: { parts: { type: string; text?: string }[] } = { parts: [] }

  // when
  await handler(input, output)

  // then
  expect(output.parts).toEqual([])
})
