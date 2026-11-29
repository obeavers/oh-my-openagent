import { describe, expect, test } from "bun:test"
import type { AtomicRecordingPort, AtomicWorkspaceDescriptor } from "@oh-my-opencode/atomic-core"
import { OmoAtomicSettingsSchema } from "@oh-my-opencode/omo-config-core"
import { unsafeTestValue } from "../../../../../test-support/unsafe-test-value"
import { createManagers } from "../../create-managers"
import { OhMyOpenCodeConfigSchema } from "../../config"
import type { TeamAtomicWorkspaces } from "../team-mode/team-runtime/atomic-member-workspace"
import type { ActiveAtomicRuntime } from "./runtime"
import { bindWorkspaceRecording, closeWorkspaceRecording } from "./workspace-recording"
import { createAtomicWorkspaceTool } from "./workspace-tool"

function makeDescriptor(overrides: Partial<AtomicWorkspaceDescriptor> = {}): AtomicWorkspaceDescriptor {
  return unsafeTestValue<AtomicWorkspaceDescriptor>({
    workspace_id: "atomic-0123456789abcdef0123456789abcdef",
    view: "atomic-0123456789abcdef0123456789abcdef",
    source_view: "dev",
    target_view: "dev",
    repository_root: "/repo",
    base_dir: "/home/.omo/atomic/wt/hash/atomic-0123456789abcdef0123456789abcdef",
    sandbox_dir: "/home/.omo/atomic/wt/hash/atomic-0123456789abcdef0123456789abcdef/tree",
    relative_cwd: ".",
    executor: "opencode",
    session_id: "ses_lead:task:11111111-1111-4111-8111-111111111111",
    work_item: "urn:atomic:intent:01TEST",
    phase: "stopped",
    lifecycle_ended: true,
    owner: {
      host: { pid: process.pid },
      child: { kind: "host-session", socket: "opencode", session_path: "ses_child" },
    },
    owner_marker_hash: "hash",
    ...overrides,
  })
}

describe("P0-3 workspace completion with team_mode disabled", () => {
  test("createManagers instantiates atomicTeamWorkspaces when team_mode is disabled and workspaceActive is true", () => {
    const runtime = unsafeTestValue<ActiveAtomicRuntime>({
      kind: "active",
      workspaceActive: true,
      settings: OmoAtomicSettingsSchema.parse({ enabled: true }),
    })
    const managers = createManagers({
      ctx: unsafeTestValue<Parameters<typeof createManagers>[0]["ctx"]>({
        directory: "/repo",
        client: {},
      }),
      pluginConfig: OhMyOpenCodeConfigSchema.parse({ team_mode: { enabled: false } }),
      tmuxConfig: unsafeTestValue<Parameters<typeof createManagers>[0]["tmuxConfig"]>({ enabled: false }),
      modelCacheState: unsafeTestValue<Parameters<typeof createManagers>[0]["modelCacheState"]>({}),
      backgroundNotificationHookEnabled: false,
      atomicRuntime: runtime,
      deps: {
        registerManagerForCleanupFn: () => {},
        initTaskToastManagerFn: () => {},
        createConfigHandlerFn: () => unsafeTestValue<ReturnType<typeof createManagers>["configHandler"]>({}),
      },
    })

    expect(managers.atomicTeamWorkspaces).toBeDefined()
  })

  test("createAtomicWorkspaceTool promotes a :task: workspace when team_mode config is omitted", async () => {
    const descriptor = makeDescriptor()
    const calls: string[] = []
    const service = {
      load: async () => descriptor,
      promote: async (id: string) => {
        calls.push(`promote:${id}`)
        return { kind: "promoted" as const, descriptor: { ...descriptor, phase: "promoted" as const } }
      },
      cleanup: async (id: string) => {
        calls.push(`cleanup:${id}`)
        return descriptor
      },
    }
    const toolDef = createAtomicWorkspaceTool({
      runtime: unsafeTestValue<ActiveAtomicRuntime>({
        scope: async (cwd: string) =>
          unsafeTestValue<Awaited<ReturnType<ActiveAtomicRuntime["scope"]>>>({
            cwd,
            repository: "/repo",
            view: "dev",
            needsReindex: false,
          }),
        backend: {},
      }),
      atomic: unsafeTestValue<TeamAtomicWorkspaces>({
        service: async () => unsafeTestValue<Awaited<ReturnType<TeamAtomicWorkspaces["service"]>>>(service),
        stop: async (id: string) => {
          calls.push(`stop:${id}`)
        },
      }),
      background: unsafeTestValue<Parameters<typeof createAtomicWorkspaceTool>[0]["background"]>({
        getTasksByParentSession: () => [],
        cancelTask: async () => false,
      }),
    })

    const output = await toolDef.execute(
      { operation: "promote", workspace_id: descriptor.workspace_id },
      unsafeTestValue<Parameters<typeof toolDef.execute>[1]>({
        sessionID: "ses_lead",
        directory: "/repo",
        abort: new AbortController().signal,
        ask: async () => {},
      }),
    )

    expect(JSON.parse(output)).toMatchObject({ kind: "promoted" })
    expect(calls).toEqual([`stop:${descriptor.workspace_id}`, `promote:${descriptor.workspace_id}`])
  })

  test.each([
    {
      name: "integrates when run_id is set",
      runId: "run-1",
      promotion: "manual" as const,
      expected: ["stop", "integrate"],
    },
    {
      name: "promotes when promotion is on_success",
      runId: undefined,
      promotion: "on_success" as const,
      expected: ["stop", "promote"],
    },
    {
      name: "leaves stopped when promotion is manual and run_id is unset",
      runId: undefined,
      promotion: "manual" as const,
      expected: ["stop"],
    },
  ])("settleDeletedTask $name", async ({ runId, promotion, expected }) => {
    const calls: string[] = []
    const descriptor = makeDescriptor(runId ? { run_id: runId } : {})
    const recording = unsafeTestValue<AtomicRecordingPort>({
      record: async () => {},
      flush: async () => ({
        started: true,
        pending: 0,
        failure: false,
        blocked: false,
        ended: true,
        turnOpen: false,
        correlation: "complete",
        ackedVerbs: ["session-start", "session-end"],
      }),
    })
    const runtime = unsafeTestValue<ActiveAtomicRuntime>({
      settings: OmoAtomicSettingsSchema.parse({ enabled: true, isolation: { promotion } }),
      backend: { recording },
      workspaceService: async () =>
        unsafeTestValue<Awaited<ReturnType<ActiveAtomicRuntime["workspaceService"]>>>({
          stop: async (id: string, settle: () => Promise<void>) => {
            await settle()
            calls.push("stop")
            return descriptor
          },
          integrate: async () => {
            calls.push("integrate")
            return descriptor
          },
          promote: async () => {
            calls.push("promote")
            return { kind: "promoted", descriptor }
          },
        }),
    })

    const sessionId = `ses_child_${Math.random()}`
    const lane = bindWorkspaceRecording(
      runtime,
      {
        agent: "opencode",
        sessionId,
        generation: 1,
        cwd: descriptor.sandbox_dir,
        repository: "/repo",
        checkout: descriptor.sandbox_dir,
        owner: "omo",
        timeoutMs: 1000,
      },
      descriptor,
    )
    if (lane === undefined) throw new Error("workspace recording lane was not bound")
    try {
      await lane.settleDeletedTask()
      expect(calls).toEqual(expected)
    } finally {
      closeWorkspaceRecording(sessionId)
    }
  })
})
