import { expect, test } from "bun:test"
import type { AtomicErrorCode } from "@oh-my-opencode/atomic-core"
import { unsafeTestValue } from "../../../../../test-support/unsafe-test-value"
import { parseAtomicReviewCommandArgs, reviewAtomicSession, rewindAtomicSession } from "./operation-call"
import type { ActiveAtomicRuntime } from "./runtime"
import { createAtomicToolsRecord } from "./tools"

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

test("#given /atomic-review flags #when parseAtomicReviewCommandArgs parses them #then review options map cleanly and invalid flags fail", () => {
  // given / when
  const parsed = parseAtomicReviewCommandArgs(
    "--from dev --to feature --intent INT-1 --change CH-1 --turn 3 --findings out.json --risk-profile strict --details --html",
  )
  const bareView = parseAtomicReviewCommandArgs("my-view --details")

  // then
  expect(parsed).toEqual({
    from: "dev",
    to: "feature",
    intent: "INT-1",
    change: "CH-1",
    turn: "3",
    findings: "out.json",
    risk_profile: "strict",
    details: true,
    html: true,
  })
  expect(bareView).toEqual({ view: "my-view", details: true })
  expect(() => parseAtomicReviewCommandArgs("--unknown foo")).toThrow()
  expect(() => parseAtomicReviewCommandArgs("--from")).toThrow()
})

test("#given an active runtime with mutations refused #when reviewAtomicSession runs #then read-only atomic_vcs review executes without holding write locks", async () => {
  // given
  const calls: unknown[] = []
  let locked = 0
  const runtime = {
    mutationRefusal: "identity_missing" as const,
    workspaceActive: true,
    saveIntent: async () => {},
    scope: async (cwd: string) =>
      unsafeTestValue<Scope>({ cwd, repository: "/repo", view: "dev", needsReindex: false }),
    sessionOperations: async () =>
      unsafeTestValue<Operations>({
        assignedIntent: () => undefined,
        execute: async (call: unknown) => {
          calls.push(call)
          return { report: { risk_rating: "low" }, auditSummary: { passed: true } }
        },
      }),
    workspaceService: async () =>
      unsafeTestValue<Awaited<ReturnType<ActiveAtomicRuntime["workspaceService"]>>>({
        acquireRecordingLock: async () => {
          locked += 1
          return () => {}
        },
      }),
  }

  // when
  const text = await reviewAtomicSession(runtime, {
    sessionID: "ses_user",
    directory: "/repo/work",
    teamIsolationEnabled: false,
    rawArgs: "--from dev --to feature --details",
  })
  const invalid = await reviewAtomicSession(runtime, {
    sessionID: "ses_user",
    directory: "/repo/work",
    teamIsolationEnabled: false,
    rawArgs: "--bad-flag",
  })

  // then
  expect(locked).toBe(0)
  expect(calls).toHaveLength(1)
  expect(calls[0]).toMatchObject({
    tool: "atomic_vcs",
    input: { operation: "review", from: "dev", to: "feature", details: true },
  })
  expect(JSON.parse(text)).toMatchObject({ report: { risk_rating: "low" }, auditSummary: { passed: true } })
  expect(JSON.parse(invalid)).toMatchObject({ error: { code: "invalid_input" } })
})

test("#given atomic_vcs review and atomic_intent publish_review tools #when executed #then review and dry_run publish_review skip mutation approval while non-dry-run publish_review asks approval", async () => {
  // given
  const executed: unknown[] = []
  const asks: string[] = []
  const runtime = unsafeTestValue<ActiveAtomicRuntime>({
    kind: "active",
    mutationRefusal: undefined,
    workspaceActive: false,
    saveIntent: async () => {},
    scope: async (cwd: string) =>
      unsafeTestValue<Scope>({ cwd, repository: "/repo", view: "dev", needsReindex: false }),
    sessionOperations: async () =>
      unsafeTestValue<Operations>({
        assignedIntent: () => undefined,
        execute: async (call: unknown) => {
          executed.push(call)
          return { ok: true }
        },
      }),
    workspaceService: async () =>
      unsafeTestValue<Awaited<ReturnType<ActiveAtomicRuntime["workspaceService"]>>>({
        acquireRecordingLock: async () => () => {},
      }),
  })
  const tools = createAtomicToolsRecord(runtime)
  const toolCtx = unsafeTestValue<Parameters<typeof tools.atomic_vcs.execute>[1]>({
    sessionID: "ses_user",
    directory: "/repo",
    abort: new AbortController().signal,
    ask: async ({ permission }: { permission: string }) => {
      asks.push(permission)
    },
  })

  // when
  await tools.atomic_vcs.execute(
    { operation: "review", from: "dev", to: "feat", risk_profile: "strict", details: true },
    toolCtx,
  )
  await tools.atomic_intent.execute(
    { operation: "publish_review", intent_id: "INT-1", findings: "findings.json", dry_run: true },
    toolCtx,
  )
  await tools.atomic_intent.execute(
    { operation: "publish_review", intent_id: "INT-1", change: "CH-1", dry_run: false },
    toolCtx,
  )

  // then
  expect(asks).toEqual(["atomic_intent"])
  expect(executed).toHaveLength(3)
  expect(executed[0]).toMatchObject({
    tool: "atomic_vcs",
    input: { operation: "review", from: "dev", to: "feat", risk_profile: "strict", details: true },
  })
  expect(executed[1]).toMatchObject({
    tool: "atomic_intent",
    input: { operation: "publish_review", intent_id: "INT-1", findings: "findings.json", dry_run: true },
  })
  expect(executed[2]).toMatchObject({
    tool: "atomic_intent",
    input: { operation: "publish_review", intent_id: "INT-1", change: "CH-1", dry_run: false },
  })
})
