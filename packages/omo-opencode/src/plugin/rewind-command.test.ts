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

test("#given Atomic is active #when /atomic-review runs #then the review runs with command arguments and its result reaches the prompt", async () => {
  // given
  const calls: Array<{ sessionID: string; args?: string }> = []
  const result = JSON.stringify({ report: { risk_rating: "medium" }, auditSummary: { passed: true } })
  const handler = createCommandExecuteBeforeHandler({
    directory: "/synthetic/project",
    hooks: unsafeTestValue<CreatedHooks>({}),
    atomicReview: async (sessionID, args) => {
      calls.push({ sessionID, args })
      return result
    },
  })
  const output: { parts: { type: string; text?: string; synthetic?: boolean }[] } = { parts: [] }

  // when
  await handler(
    { command: "atomic-review", sessionID: "ses_user", arguments: "--from dev --to feat --details" },
    output,
  )

  // then
  expect(calls).toEqual([{ sessionID: "ses_user", args: "--from dev --to feat --details" }])
  expect(output.parts).toHaveLength(1)
  expect(output.parts[0]).toMatchObject({ type: "text", synthetic: true })
  expect(output.parts[0]?.text).toContain("<atomic-review>")
  expect(output.parts[0]?.text).toContain(result)
})

test("#given Atomic is disabled #when /atomic-review is typed #then no review runs and nothing is added", async () => {
  // given
  const handler = createCommandExecuteBeforeHandler({
    directory: "/synthetic/project",
    hooks: unsafeTestValue<CreatedHooks>({}),
  })
  const output: { parts: { type: string; text?: string }[] } = { parts: [] }

  // when
  await handler({ command: "atomic-review", sessionID: "ses_user", arguments: "--details" }, output)

  // then
  expect(output.parts).toEqual([])
})
