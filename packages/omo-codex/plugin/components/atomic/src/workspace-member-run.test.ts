import { expect, test } from "bun:test"
import type { AtomicWorkspaceRequest, AtomicWorkspaceService } from "../../../../../atomic-core/src/index"
import { OmoAtomicSettingsSchema } from "../../../../../omo-config-core/src/index"
import { capability } from "./managed-codex"
import { runManagedMember } from "./workspace-member-run"

test("#given a member whose app-server fails mid-run #when the run aborts #then the workspace lifecycle is stopped with the configured lease", async () => {
  // given
  const isolation = OmoAtomicSettingsSchema.parse({ enabled: true, isolation: { lease_seconds: 600 } }).isolation
  const prepared: AtomicWorkspaceRequest[] = []
  const stopped: string[] = []
  let closed = false
  const service = {
    async prepare(request: AtomicWorkspaceRequest) {
      prepared.push(request)
      return { descriptor: { workspace_id: "workspace-fixture" }, cwd: "/fixture/sandbox" }
    },
    async setChild() {
      return {}
    },
    async stop(id: string, settle: () => Promise<void>) {
      await settle()
      stopped.push(id)
      return {}
    },
  } as unknown as Pick<AtomicWorkspaceService, "prepare" | "setChild" | "stop">
  const codex = {
    pid: 4242,
    events: [],
    initialize: async () => undefined,
    checkCwd: async () => undefined,
    open: async () => {
      throw capability("fixture open failed")
    },
    turn: async () => "turn",
    close: async () => {
      closed = true
    },
  }

  // when
  const failure = await runManagedMember({
    service,
    isolation,
    owner: { team: "team", member: "A", session: "owner-session" },
    repository: "/fixture/repo",
    view: "main",
    intent: "intent",
    prompt: "prompt",
    nonce: "nonce",
    allocated: async () => undefined,
    start: () => codex,
  }).then(
    () => undefined,
    (error: unknown) => error,
  )

  // then
  expect(failure instanceof Error && failure.message).toBe("fixture open failed")
  expect(closed).toBe(true)
  expect(prepared.map((request) => request.leaseSeconds)).toEqual([600])
  expect(stopped).toEqual(["workspace-fixture"])
})

test("#given a team run view binding #when runManagedMember prepares a workspace #then runId and recorderSessionId are forwarded without overriding targetView", async () => {
  // given
  const isolation = OmoAtomicSettingsSchema.parse({ enabled: true, isolation: { lease_seconds: 600 } }).isolation
  const prepared: AtomicWorkspaceRequest[] = []
  const service = {
    async prepare(request: AtomicWorkspaceRequest) {
      prepared.push(request)
      return { descriptor: { workspace_id: "workspace-run-child" }, cwd: "/fixture/sandbox" }
    },
    async setChild() {
      return {}
    },
    async stop(_id: string, settle: () => Promise<void>) {
      await settle()
      return {}
    },
  } as unknown as Pick<AtomicWorkspaceService, "prepare" | "setChild" | "stop">
  const codex = {
    pid: 4242,
    events: [],
    initialize: async () => {
      throw capability("stop after prepare")
    },
    checkCwd: async () => undefined,
    open: async () => "thread-1",
    turn: async () => "turn-1",
    close: async () => undefined,
  }

  // when
  await runManagedMember({
    service,
    isolation,
    owner: { team: "team-1", member: "A", session: "owner-session" },
    repository: "/fixture/repo",
    view: "dev",
    runId: "team-1",
    recorderSessionId: "codex-team-run:team-1",
    intent: "intent-1",
    prompt: "prompt",
    nonce: "nonce",
    allocated: async () => undefined,
    start: () => codex,
  }).catch(() => undefined)

  // then
  expect(prepared).toHaveLength(1)
  expect(prepared[0]).toMatchObject({
    cwd: "/fixture/repo",
    runId: "team-1",
    recorderSessionId: "codex-team-run:team-1",
    sessionId: "owner-session",
    executor: "codex",
    workItem: "intent-1",
    leaseSeconds: 600,
  })
  expect(prepared[0]?.sourceView).toBeUndefined()
  expect(prepared[0]?.targetView).toBeUndefined()
})
