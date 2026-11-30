import { afterEach, describe, expect, test } from "bun:test"
import { AtomicError, type AtomicWorkspaceDescriptor } from "@oh-my-opencode/atomic-core"
import { OmoAtomicSettingsSchema } from "@oh-my-opencode/omo-config-core"
import { unsafeTestValue } from "../../../../../test-support/unsafe-test-value"
import { clearTeamSessionRegistry, registerTeamSession } from "../team-mode/team-session-registry"
import type { ActiveAtomicRuntime } from "./runtime"
import { createAtomicTaskAdmission } from "./task-workspace"

afterEach(() => {
  clearTeamSessionRegistry()
})

function createFixture(options: {
  assignedIntent?: string
  intents?: Array<{ id: string; status: string }>
  intentListError?: Error
}) {
  const prepareCalls: Array<Record<string, unknown>> = []
  const descriptor = unsafeTestValue<AtomicWorkspaceDescriptor>({
    workspace_id: "atomic-0123456789abcdef0123456789abcdef",
    sandbox_dir: "/tmp/sandbox/tree",
  })
  const runtime = unsafeTestValue<ActiveAtomicRuntime>({
    leaseSeconds: 600,
    settings: OmoAtomicSettingsSchema.parse({ enabled: true, isolation: { subagents: true } }),
    recordingOwner: async () => "omo",
    sessionOperations: async () =>
      unsafeTestValue<Awaited<ReturnType<ActiveAtomicRuntime["sessionOperations"]>>>({
        assignedIntent: () => options.assignedIntent,
      }),
    ready: {
      client: {
        intentList: async () => {
          if (options.intentListError) throw options.intentListError
          return options.intents ?? []
        },
      },
    },
    workspaceService: async () =>
      unsafeTestValue<Awaited<ReturnType<ActiveAtomicRuntime["workspaceService"]>>>({
        prepare: async (request: Record<string, unknown>) => {
          prepareCalls.push(request)
          return { cwd: descriptor.sandbox_dir, descriptor }
        },
        setChild: async () => descriptor,
        stop: async () => descriptor,
        cleanup: async () => ({ kind: "cleaned" as const, workspaceId: descriptor.workspace_id }),
      }),
  })
  const admit = createAtomicTaskAdmission(
    runtime,
    unsafeTestValue<Parameters<typeof createAtomicTaskAdmission>[1]>({ client: {}, directory: "/repo" }),
  )
  return { admit, prepareCalls }
}

describe("createAtomicTaskAdmission", () => {
  test("#given an active team lead delegating an ad-hoc writing task #when admitted #then prepare receives no team runId", async () => {
    // given
    registerTeamSession("ses_lead", { teamRunId: "team-run-fixed-2", memberName: "lead", role: "lead" })
    const { admit, prepareCalls } = createFixture({
      assignedIntent: "INTENT-1",
      intents: [{ id: "INTENT-1", status: "in_progress" }],
    })

    // when
    const admitted = await admit({ cwd: "/repo", parent: "ses_lead", agent: "sisyphus-junior" })

    // then
    expect(admitted?.kind).toBe("workspace")
    expect(prepareCalls).toHaveLength(1)
    expect(prepareCalls[0]).toMatchObject({
      cwd: "/repo",
      workItem: "INTENT-1",
      recorderSessionId: "ses_lead",
      executor: "opencode",
      leaseSeconds: 600,
    })
    expect(prepareCalls[0]).not.toHaveProperty("runId")
    expect(String(prepareCalls[0]?.sessionId)).toMatch(/^ses_lead:task:/)
  })

  test("#given an assigned intent that is not in_progress #when admitted #then admission rejects with invalid_input without preparing", async () => {
    // given
    const { admit, prepareCalls } = createFixture({
      assignedIntent: "INTENT-DONE",
      intents: [{ id: "INTENT-DONE", status: "completed" }],
    })

    // when / then
    await expect(admit({ cwd: "/repo", parent: "ses_lead", agent: "sisyphus-junior" })).rejects.toMatchObject({
      code: "invalid_input",
    })
    expect(prepareCalls).toHaveLength(0)
  })

  test("#given intentList fails during lookup #when admitted #then admission degrades cleanly with invalid_input without preparing", async () => {
    // given
    const { admit, prepareCalls } = createFixture({
      assignedIntent: "INTENT-1",
      intentListError: new AtomicError("command_failed", { operation: "intent list", sideEffectsPossible: false }),
    })

    // when / then
    await expect(admit({ cwd: "/repo", parent: "ses_lead", agent: "sisyphus-junior" })).rejects.toMatchObject({
      code: "invalid_input",
    })
    expect(prepareCalls).toHaveLength(0)
  })
})
