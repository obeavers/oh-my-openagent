import { expect, test } from "bun:test"
import type { AtomicErrorCode } from "@oh-my-opencode/atomic-core"
import { unsafeTestValue } from "../../../../../test-support/unsafe-test-value"
import { rewindAtomicSession } from "./operation-call"
import type { ActiveAtomicRuntime } from "./runtime"

type Operations = Awaited<ReturnType<ActiveAtomicRuntime["sessionOperations"]>>
type Scope = Awaited<ReturnType<ActiveAtomicRuntime["scope"]>>

function setup(
  options: {
    readonly refusal?: AtomicErrorCode
    readonly sandboxSession?: string
    readonly workspaceActive?: boolean
  } = {},
) {
  const calls: unknown[] = []
  const sessions: string[] = []
  let released = 0
  const workspace =
    options.sandboxSession === undefined
      ? {}
      : { workspace: { owner: { child: { kind: "host-session", session_path: options.sandboxSession } } } }
  const runtime = {
    mutationRefusal: options.refusal,
    workspaceActive: options.workspaceActive ?? false,
    saveIntent: async () => {},
    scope: async (cwd: string) =>
      unsafeTestValue<Scope>({ cwd, repository: "/repo", view: "dev", needsReindex: false, ...workspace }),
    sessionOperations: async (sessionId: string) => {
      sessions.push(sessionId)
      return unsafeTestValue<Operations>({
        assignedIntent: () => undefined,
        execute: async (call: unknown) => {
          calls.push(call)
          return { kind: "undone", target: { id: "OPAAAA" } }
        },
      })
    },
    workspaceService: async () =>
      unsafeTestValue<Awaited<ReturnType<ActiveAtomicRuntime["workspaceService"]>>>({
        acquireRecordingLock: async () => () => {
          released += 1
        },
      }),
  }
  const rewind = (sessionID: string) =>
    rewindAtomicSession(runtime, { sessionID, directory: "/repo/work", teamIsolationEnabled: false })
  return { calls, sessions, rewind, released: () => released }
}

test("#given an active runtime #when /rewind runs #then the session's guarded undo executes and its result is returned", async () => {
  // given
  const { calls, sessions, rewind } = setup()

  // when
  const text = await rewind("ses_user")

  // then
  expect(sessions).toEqual(["ses_user"])
  expect(calls).toHaveLength(1)
  expect(calls[0]).toMatchObject({ tool: "atomic_op", input: { operation: "undo" }, ownedSandbox: false })
  expect(JSON.parse(text)).toEqual({ kind: "undone", target: { id: "OPAAAA" } })
})

test.each([
  ["ses_user", true],
  ["ses_other", false],
] as const)(
  "#given a sandbox attached to %s #when ses_user rewinds #then sandbox ownership is %s and the checkout lock is held",
  async (sandboxSession, owned) => {
    // given
    const { calls, rewind, released } = setup({ sandboxSession })

    // when
    await rewind("ses_user")

    // then
    expect(calls[0]).toMatchObject({ ownedSandbox: owned })
    expect(released()).toBe(1)
  },
)

test("#given mutations are refused #when /rewind runs #then nothing executes and the refusal is typed", async () => {
  // given
  const { calls, rewind } = setup({ refusal: "identity_missing" })

  // when
  const text = await rewind("ses_user")

  // then
  expect(calls).toHaveLength(0)
  expect(JSON.parse(text)).toMatchObject({ error: { code: "identity_missing", sideEffectsPossible: false } })
})

test("#given workspaceActive is true and teamIsolationEnabled is false #when a canonical write runs #then the canonical checkout lock is acquired and released", async () => {
  // given
  const { calls, rewind, released } = setup({ workspaceActive: true })

  // when
  await rewind("ses_user")

  // then
  expect(calls).toHaveLength(1)
  expect(released()).toBe(1)
})
