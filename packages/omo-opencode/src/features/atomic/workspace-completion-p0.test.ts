import { describe, expect, test } from "bun:test"
import type { AtomicRecordingPort, AtomicWorkspaceDescriptor } from "@oh-my-opencode/atomic-core"
import { OmoAtomicSettingsSchema } from "@oh-my-opencode/omo-config-core"
import { unsafeTestValue } from "../../../../../test-support/unsafe-test-value"
import { createManagers } from "../../create-managers"
import { OhMyOpenCodeConfigSchema } from "../../config"
import {
  createTeamAtomicWorkspaces,
  type TeamAtomicWorkspaces,
} from "../team-mode/team-runtime/atomic-member-workspace"
import type { ActiveAtomicRuntime } from "./runtime"
import { bindWorkspaceRecording, closeWorkspaceRecording, settleTaskWorkspace } from "./workspace-recording"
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
      name: "completed integrates when run_id is set",
      outcome: "completed" as const,
      runId: "run-1",
      promotion: "manual" as const,
      expected: ["stop", "integrate"],
    },
    {
      name: "completed promotes and cleans up when promotion is on_success",
      outcome: "completed" as const,
      runId: undefined,
      promotion: "on_success" as const,
      expected: ["stop", "promote", "cleanup"],
    },
    {
      name: "completed leaves stopped when promotion is manual and run_id is unset",
      outcome: "completed" as const,
      runId: undefined,
      promotion: "manual" as const,
      expected: ["stop"],
    },
    {
      name: "error never promotes even when promotion is on_success",
      outcome: "error" as const,
      runId: undefined,
      promotion: "on_success" as const,
      expected: ["stop"],
    },
    {
      name: "cancelled never promotes even when promotion is on_success",
      outcome: "cancelled" as const,
      runId: undefined,
      promotion: "on_success" as const,
      expected: ["stop"],
    },
    {
      name: "interrupt never integrates even when run_id is set",
      outcome: "interrupt" as const,
      runId: "run-1",
      promotion: "on_success" as const,
      expected: ["stop"],
    },
    {
      name: "deleted never promotes even when promotion is on_success",
      outcome: "deleted" as const,
      runId: undefined,
      promotion: "on_success" as const,
      expected: ["stop"],
    },
  ])("settleTaskWorkspace $name", async ({ outcome, runId, promotion, expected }) => {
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
          cleanup: async () => {
            calls.push("cleanup")
            return { kind: "cleaned", descriptor }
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
      await settleTaskWorkspace(sessionId, outcome)
      // A subsequent session.deleted settlement is a no-op once already settled.
      await lane.settleDeletedTask()
      expect(calls).toEqual(expected)
    } finally {
      closeWorkspaceRecording(sessionId)
    }
  })
})

describe("OpenCode run-view promotion and remediation", () => {
  test("#given isolation.promotion is on_success #when startTeam creates a run #then promotion is forwarded to service.createRun", async () => {
    // given
    const createRunCalls: Array<Record<string, unknown>> = []
    const finishRunCalls: Array<Record<string, unknown>> = []
    const runtime = unsafeTestValue<ActiveAtomicRuntime>({
      teamIsolation: true,
      workspaceActive: true,
      leaseSeconds: 600,
      settings: OmoAtomicSettingsSchema.parse({ enabled: true, isolation: { promotion: "on_success" } }),
      scope: async (cwd: string) =>
        unsafeTestValue<Awaited<ReturnType<ActiveAtomicRuntime["scope"]>>>({
          cwd,
          repository: "/repo",
          view: "dev",
          clean: true,
          needsReindex: false,
        }),
      recordingOwner: async () => "omo",
      sessionOperations: async () =>
        unsafeTestValue<Awaited<ReturnType<ActiveAtomicRuntime["sessionOperations"]>>>({
          assignedIntent: () => "INTENT-1",
        }),
      ready: {
        client: {
          intentList: async () => [{ id: "INTENT-1", status: "in_progress" }],
        },
      },
      workspaceService: async () =>
        unsafeTestValue<Awaited<ReturnType<ActiveAtomicRuntime["workspaceService"]>>>({
          createRun: async (request: Record<string, unknown>) => {
            createRunCalls.push(request)
            return `omo-run-${String(request.runId)}`
          },
          finishRun: async (request: Record<string, unknown>) => {
            finishRunCalls.push(request)
            return "promoted" as const
          },
        }),
    })
    const workspaces = createTeamAtomicWorkspaces(
      runtime,
      unsafeTestValue<Parameters<typeof createTeamAtomicWorkspaces>[1]>({ client: {}, directory: "/repo" }),
    )

    // when
    const started = await workspaces.startTeam("/repo", "ses_lead")
    if (started.kind !== "atomic") throw new Error("Expected atomic isolation")
    const view = await started.createRun("run_promo_1", 2)
    const outcome = await workspaces.finishTeamRun("run_promo_1", "ses_lead", [
      "atomic-0123456789abcdef0123456789abcdef",
    ])

    // then
    expect(view).toBe("omo-run-run_promo_1")
    expect(createRunCalls).toEqual([
      {
        cwd: "/repo",
        sessionId: "ses_lead",
        runId: "run_promo_1",
        workItem: "INTENT-1",
        expectedChildren: 2,
        promotion: "on_success",
      },
    ])
    expect(outcome).toBe("promoted")
    expect(finishRunCalls).toEqual([
      {
        runId: "run_promo_1",
        sessionId: "ses_lead",
        workspaces: ["atomic-0123456789abcdef0123456789abcdef"],
        audit: { enabled: true, block_on: "critical" },
      },
    ])
  })

  test("#given an owned run child awaiting remediation #when remediate, promote, and finish_run execute #then remediation prepares, integrates, and finalizes the run", async () => {
    // given
    const originalId = "atomic-0123456789abcdef0123456789abcdef"
    const replacementId = "atomic-fedcba9876543210fedcba9876543210"
    const original = makeDescriptor({
      workspace_id: originalId,
      view: originalId,
      run_id: "run-42",
      target_view: "omo-run-run-42",
      session_id: "ses_lead:team:11111111-1111-4111-8111-111111111111",
    })
    const replacement = makeDescriptor({
      workspace_id: replacementId,
      view: replacementId,
      run_id: "run-42",
      target_view: "omo-run-run-42",
      remediates: originalId,
      session_id: "ses_lead:team:22222222-2222-4222-8222-222222222222",
    })
    const descriptors = new Map<string, AtomicWorkspaceDescriptor>([[originalId, original]])
    const prepareCalls: Array<Record<string, unknown>> = []
    const integrateCalls: string[] = []
    const finishCalls: Array<Record<string, unknown>> = []
    const service = {
      load: async (id: string) => {
        const found = descriptors.get(id)
        if (!found) throw Object.assign(new Error("missing"), { code: "ENOENT" })
        return found
      },
      prepare: async (request: Record<string, unknown>) => {
        prepareCalls.push(request)
        descriptors.set(replacementId, replacement)
        return { cwd: replacement.sandbox_dir, descriptor: replacement }
      },
      integrate: async (id: string) => {
        integrateCalls.push(id)
        const integrated = { ...replacement, phase: "integrated" as const }
        descriptors.set(id, integrated)
        return integrated
      },
      promote: async () => {
        throw new Error("run children should integrate rather than direct-promote")
      },
      cleanup: async () => original,
      finishRun: async (request: Record<string, unknown>) => {
        finishCalls.push(request)
        return "promoted" as const
      },
    }
    const toolDef = createAtomicWorkspaceTool({
      runtime: unsafeTestValue<ActiveAtomicRuntime>({
        leaseSeconds: 900,
        scope: async (cwd: string) =>
          unsafeTestValue<Awaited<ReturnType<ActiveAtomicRuntime["scope"]>>>({
            cwd,
            repository: "/repo",
            view: "dev",
            clean: true,
            needsReindex: false,
          }),
        backend: {
          inspectRunChild: async (id: string) =>
            id === originalId
              ? unsafeTestValue<
                  NonNullable<Awaited<ReturnType<NonNullable<ActiveAtomicRuntime["backend"]["inspectRunChild"]>>>>
                >({ item: { workspace: originalId, runId: "run-42", phase: "remediation" } })
              : null,
        },
      }),
      atomic: unsafeTestValue<TeamAtomicWorkspaces>({
        service: async () => unsafeTestValue<Awaited<ReturnType<TeamAtomicWorkspaces["service"]>>>(service),
        stop: async () => {},
      }),
      background: unsafeTestValue<Parameters<typeof createAtomicWorkspaceTool>[0]["background"]>({
        getTasksByParentSession: () => [],
        cancelTask: async () => false,
      }),
    })
    const toolCtx = unsafeTestValue<Parameters<typeof toolDef.execute>[1]>({
      sessionID: "ses_lead",
      directory: "/repo",
      abort: new AbortController().signal,
      ask: async () => {},
    })

    // when
    const remediated = JSON.parse(await toolDef.execute({ operation: "remediate", remediates: originalId }, toolCtx))
    const integrated = JSON.parse(await toolDef.execute({ operation: "promote", workspace_id: replacementId }, toolCtx))
    const finished = JSON.parse(
      await toolDef.execute({ operation: "finish_run", run_id: "run-42", workspace_ids: [replacementId] }, toolCtx),
    )

    // then
    expect(remediated).toMatchObject({
      run_id: "run-42",
      remediates: originalId,
      cwd: replacement.sandbox_dir,
      descriptor: { workspace_id: replacementId },
    })
    expect(prepareCalls).toHaveLength(1)
    expect(prepareCalls[0]).toMatchObject({
      cwd: "/repo",
      runId: "run-42",
      remediates: originalId,
      recorderSessionId: "ses_lead",
      executor: "opencode",
      workItem: original.work_item,
      leaseSeconds: 900,
    })
    expect(integrateCalls).toEqual([replacementId])
    expect(integrated).toMatchObject({ workspace_id: replacementId, phase: "integrated" })
    expect(finished).toEqual({ run_id: "run-42", workspaces: [replacementId], outcome: "promoted" })
    expect(finishCalls).toEqual([
      { runId: "run-42", sessionId: "ses_lead", workspaces: [replacementId], explicit: true },
    ])
  })

  test("#given a non-owner session #when calling finish_run or remediate #then unauthorized is returned without mutating", async () => {
    // given
    const originalId = "atomic-0123456789abcdef0123456789abcdef"
    const original = makeDescriptor({
      workspace_id: originalId,
      run_id: "run-42",
      session_id: "ses_lead:team:11111111-1111-4111-8111-111111111111",
    })
    let mutated = false
    const service = {
      load: async () => original,
      prepare: async () => {
        mutated = true
        return { cwd: original.sandbox_dir, descriptor: original }
      },
      finishRun: async () => {
        mutated = true
        return "promoted" as const
      },
      integrate: async () => original,
      promote: async () => ({ kind: "promoted" as const, descriptor: original }),
      cleanup: async () => original,
    }
    const toolDef = createAtomicWorkspaceTool({
      runtime: unsafeTestValue<ActiveAtomicRuntime>({
        leaseSeconds: 600,
        scope: async (cwd: string) =>
          unsafeTestValue<Awaited<ReturnType<ActiveAtomicRuntime["scope"]>>>({
            cwd,
            repository: "/repo",
            view: "dev",
            clean: true,
            needsReindex: false,
          }),
        backend: {},
      }),
      atomic: unsafeTestValue<TeamAtomicWorkspaces>({
        service: async () => unsafeTestValue<Awaited<ReturnType<TeamAtomicWorkspaces["service"]>>>(service),
        stop: async () => {},
      }),
      background: unsafeTestValue<Parameters<typeof createAtomicWorkspaceTool>[0]["background"]>({
        getTasksByParentSession: () => [],
        cancelTask: async () => false,
      }),
    })
    const intruderCtx = unsafeTestValue<Parameters<typeof toolDef.execute>[1]>({
      sessionID: "ses_other",
      directory: "/repo",
      abort: new AbortController().signal,
      ask: async () => {},
    })

    // when
    const finishRes = JSON.parse(
      await toolDef.execute({ operation: "finish_run", run_id: "run-42", workspace_ids: [originalId] }, intruderCtx),
    )
    const remRes = JSON.parse(await toolDef.execute({ operation: "remediate", workspace_id: originalId }, intruderCtx))

    // then
    expect(finishRes.error?.code).toBe("unauthorized")
    expect(remRes.error?.code).toBe("unauthorized")
    expect(mutated).toBe(false)
  })

  test("#given owned :task: and :team: workspaces #when list and inspect execute #then list filters by owner/run and inspect refuses non-owners", async () => {
    // given
    const taskWs = makeDescriptor({
      workspace_id: "atomic-11111111111111111111111111111111",
      session_id: "ses_lead:task:11111111-1111-4111-8111-111111111111",
    })
    const teamWs = makeDescriptor({
      workspace_id: "atomic-22222222222222222222222222222222",
      session_id: "ses_lead:team:22222222-2222-4222-8222-222222222222",
      run_id: "run-99",
    })
    const foreignWs = makeDescriptor({
      workspace_id: "atomic-33333333333333333333333333333333",
      session_id: "ses_other:task:33333333-3333-4333-8333-333333333333",
    })
    const byId = new Map<string, AtomicWorkspaceDescriptor>([
      [taskWs.workspace_id, taskWs],
      [teamWs.workspace_id, teamWs],
      [foreignWs.workspace_id, foreignWs],
    ])
    const toolDef = createAtomicWorkspaceTool({
      runtime: unsafeTestValue<ActiveAtomicRuntime>({
        scope: async (cwd: string) =>
          unsafeTestValue<Awaited<ReturnType<ActiveAtomicRuntime["scope"]>>>({
            cwd,
            repository: "/repo",
            view: "dev",
            clean: true,
            needsReindex: false,
          }),
        backend: {},
      }),
      atomic: unsafeTestValue<TeamAtomicWorkspaces>({
        list: async (leadSessionId: string) =>
          [...byId.values()].filter((entry) => entry.session_id.startsWith(`${leadSessionId}:`)),
        service: async () =>
          unsafeTestValue<Awaited<ReturnType<TeamAtomicWorkspaces["service"]>>>({
            load: async (id: string) => {
              const found = byId.get(id)
              if (!found) throw Object.assign(new Error("missing"), { code: "ENOENT" })
              return found
            },
          }),
        stop: async () => {},
      }),
      background: unsafeTestValue<Parameters<typeof createAtomicWorkspaceTool>[0]["background"]>({
        getTasksByParentSession: () => [],
        cancelTask: async () => false,
      }),
    })
    const leadCtx = unsafeTestValue<Parameters<typeof toolDef.execute>[1]>({
      sessionID: "ses_lead",
      directory: "/repo",
      abort: new AbortController().signal,
      ask: async () => {},
    })
    const otherCtx = unsafeTestValue<Parameters<typeof toolDef.execute>[1]>({
      sessionID: "ses_other",
      directory: "/repo",
      abort: new AbortController().signal,
      ask: async () => {},
    })

    // when
    const listedAll = JSON.parse(await toolDef.execute({ operation: "list" }, leadCtx))
    const listedRun = JSON.parse(await toolDef.execute({ operation: "list", run_id: "run-99" }, leadCtx))
    const ownInspect = JSON.parse(
      await toolDef.execute({ operation: "inspect", workspace_id: taskWs.workspace_id }, leadCtx),
    )
    const intruderInspect = JSON.parse(
      await toolDef.execute({ operation: "inspect", workspace_id: taskWs.workspace_id }, otherCtx),
    )

    // then
    expect(listedAll.workspaces.map((w: AtomicWorkspaceDescriptor) => w.workspace_id)).toEqual([
      taskWs.workspace_id,
      teamWs.workspace_id,
    ])
    expect(listedRun.workspaces.map((w: AtomicWorkspaceDescriptor) => w.workspace_id)).toEqual([teamWs.workspace_id])
    expect(ownInspect.workspace_id).toBe(taskWs.workspace_id)
    expect(intruderInspect.error?.code).toBe("unauthorized")
  })

  test("#given isolation.audit blocks promotion #when promote and finish_run execute #then audit_blocked and auditSummary are returned and audit options are forwarded", async () => {
    // given
    const taskWs = makeDescriptor({
      workspace_id: "atomic-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      session_id: "ses_lead:task:11111111-1111-4111-8111-111111111111",
    })
    const runWs = makeDescriptor({
      workspace_id: "atomic-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      run_id: "run-audit-1",
      session_id: "ses_lead:team:22222222-2222-4222-8222-222222222222",
    })
    const descriptors = new Map<string, AtomicWorkspaceDescriptor>([
      [taskWs.workspace_id, taskWs],
      [runWs.workspace_id, runWs],
    ])
    const auditSummary = {
      passed: false,
      blockOn: "high" as const,
      riskRating: "critical",
      blockingFindings: [
        { severity: "critical", category: "security", title: "SQL injection", file: "src/db.ts", line: 42 },
      ],
      totalFindings: 1,
    }
    const reviewReport = { risk_rating: "critical", findings: auditSummary.blockingFindings }
    const promoteArgs: unknown[] = []
    const finishDetailedArgs: unknown[] = []
    const service = {
      load: async (id: string) => {
        const found = descriptors.get(id)
        if (!found) throw Object.assign(new Error("missing"), { code: "ENOENT" })
        return found
      },
      promote: async (id: string, audit?: unknown) => {
        promoteArgs.push({ id, audit })
        return { kind: "audit_blocked" as const, descriptor: taskWs, reviewReport, auditSummary }
      },
      finishRun: async () => "review_required" as const,
      finishRunDetailed: async (request: Record<string, unknown>) => {
        finishDetailedArgs.push(request)
        return {
          status: "review_required" as const,
          reason: "audit_blocked" as const,
          auditSummary,
          reviewReport,
        }
      },
      integrate: async () => runWs,
      cleanup: async () => taskWs,
      prepare: async () => ({ cwd: taskWs.sandbox_dir, descriptor: taskWs }),
    }
    const toolDef = createAtomicWorkspaceTool({
      runtime: unsafeTestValue<ActiveAtomicRuntime>({
        settings: OmoAtomicSettingsSchema.parse({
          enabled: true,
          isolation: { audit: { enabled: true, block_on: "high", risk_profile: "strict" } },
        }),
        scope: async (cwd: string) =>
          unsafeTestValue<Awaited<ReturnType<ActiveAtomicRuntime["scope"]>>>({
            cwd,
            repository: "/repo",
            view: "dev",
            clean: true,
            needsReindex: false,
          }),
        backend: {},
      }),
      atomic: unsafeTestValue<TeamAtomicWorkspaces>({
        service: async () => unsafeTestValue<Awaited<ReturnType<TeamAtomicWorkspaces["service"]>>>(service),
        stop: async () => {},
      }),
      background: unsafeTestValue<Parameters<typeof createAtomicWorkspaceTool>[0]["background"]>({
        getTasksByParentSession: () => [],
        cancelTask: async () => false,
      }),
    })
    const toolCtx = unsafeTestValue<Parameters<typeof toolDef.execute>[1]>({
      sessionID: "ses_lead",
      directory: "/repo",
      abort: new AbortController().signal,
      ask: async () => {},
    })

    // when
    const promoted = JSON.parse(
      await toolDef.execute({ operation: "promote", workspace_id: taskWs.workspace_id }, toolCtx),
    )
    const finished = JSON.parse(
      await toolDef.execute(
        { operation: "finish_run", run_id: "run-audit-1", workspace_ids: [runWs.workspace_id] },
        toolCtx,
      ),
    )

    // then
    expect(promoteArgs).toEqual([
      { id: taskWs.workspace_id, audit: { enabled: true, block_on: "high", risk_profile: "strict" } },
    ])
    expect(promoted).toMatchObject({ kind: "audit_blocked", auditSummary, reviewReport })
    expect(finishDetailedArgs).toEqual([
      {
        runId: "run-audit-1",
        sessionId: "ses_lead",
        workspaces: [runWs.workspace_id],
        explicit: true,
        audit: { enabled: true, block_on: "high", risk_profile: "strict" },
      },
    ])
    expect(finished).toMatchObject({
      run_id: "run-audit-1",
      workspaces: [runWs.workspace_id],
      outcome: "review_required",
      reason: "audit_blocked",
      auditSummary,
      reviewReport,
    })
  })

  test("#given on_success promotion is blocked by audit #when settleTaskWorkspace completes #then workspace is retained without cleanup", async () => {
    // given
    const calls: string[] = []
    const descriptor = makeDescriptor()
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
      settings: OmoAtomicSettingsSchema.parse({
        enabled: true,
        isolation: { promotion: "on_success", audit: { enabled: true, block_on: "critical" } },
      }),
      backend: { recording },
      workspaceService: async () =>
        unsafeTestValue<Awaited<ReturnType<ActiveAtomicRuntime["workspaceService"]>>>({
          stop: async (_id: string, settle: () => Promise<void>) => {
            await settle()
            calls.push("stop")
            return descriptor
          },
          promote: async () => {
            calls.push("promote")
            return {
              kind: "audit_blocked",
              descriptor,
              reviewReport: {},
              auditSummary: {
                passed: false,
                blockOn: "critical",
                riskRating: "critical",
                blockingFindings: [{ severity: "critical", title: "Secret leaked" }],
                totalFindings: 1,
              },
            }
          },
          cleanup: async () => {
            calls.push("cleanup")
            return { kind: "cleaned", descriptor }
          },
        }),
    })
    const sessionId = `ses_audit_blocked_${Math.random()}`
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
      // when
      await settleTaskWorkspace(sessionId, "completed")

      // then
      expect(calls).toEqual(["stop", "promote"])
    } finally {
      closeWorkspaceRecording(sessionId)
    }
  })

  test("#given team isolation intent_policy auto_kickoff vs require_started #when startTeam runs without an intent #then only auto_kickoff kicks off an intent", async () => {
    // given
    const buildWorkspaces = (intentPolicy: "require_started" | "auto_kickoff") => {
      const kickoffCalls: string[] = []
      const intents: Array<{ id: string; status: string }> = []
      const runtime = unsafeTestValue<ActiveAtomicRuntime>({
        teamIsolation: true,
        workspaceActive: true,
        leaseSeconds: 600,
        settings: OmoAtomicSettingsSchema.parse({
          enabled: true,
          isolation: { intent_policy: intentPolicy },
        }),
        scope: async (cwd: string) =>
          unsafeTestValue<Awaited<ReturnType<ActiveAtomicRuntime["scope"]>>>({
            cwd,
            repository: "/repo",
            view: "dev",
            clean: true,
            needsReindex: false,
          }),
        recordingOwner: async () => "omo",
        kickoffIntent: async (sessionId) => {
          kickoffCalls.push(sessionId)
          intents.push({ id: "INTENT-TEAM-AUTO", status: "in_progress" })
          return "INTENT-TEAM-AUTO"
        },
        sessionOperations: async () =>
          unsafeTestValue<Awaited<ReturnType<ActiveAtomicRuntime["sessionOperations"]>>>({
            assignedIntent: () => undefined,
          }),
        ready: {
          client: {
            intentList: async () => intents,
          },
        },
        workspaceService: async () =>
          unsafeTestValue<Awaited<ReturnType<ActiveAtomicRuntime["workspaceService"]>>>({
            createRun: async () => "omo-run-1",
            prepare: async () => ({ cwd: "/tmp/wt", descriptor: makeDescriptor() }),
          }),
      })
      const workspaces = createTeamAtomicWorkspaces(
        runtime,
        unsafeTestValue<Parameters<typeof createTeamAtomicWorkspaces>[1]>({ client: {}, directory: "/repo" }),
      )
      return { workspaces, kickoffCalls }
    }

    // when / then: require_started rejects without calling kickoffIntent
    const strict = buildWorkspaces("require_started")
    await expect(strict.workspaces.startTeam("/repo", "ses_lead")).rejects.toMatchObject({ code: "invalid_input" })
    expect(strict.kickoffCalls).toEqual([])

    // when / then: auto_kickoff kicks off and admits
    const auto = buildWorkspaces("auto_kickoff")
    const started = await auto.workspaces.startTeam("/repo", "ses_lead")
    expect(started.kind).toBe("atomic")
    expect(auto.kickoffCalls).toEqual(["ses_lead"])
  })
})
