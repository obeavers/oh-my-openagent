import { afterEach, describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { AtomicError, type AtomicWorkspaceDescriptor } from "@oh-my-opencode/atomic-core"
import { OmoAtomicSettingsSchema } from "@oh-my-opencode/omo-config-core"

import { readFixture } from "../../../atomic-core/src/__fixtures__/replay-spawn"
import { workspaceFixture } from "../../../atomic-core/src/workspace-test-fixture"
import { buildTaskSnapshot } from "../tools/output/snapshot"
import { recordSummary } from "../tools/task/result-details"
import type { DagNodeId, DagRunId } from "../dag/types"
import { atomicAllocationOwner, ownsAtomicTaskWorkspace } from "./workspace-lifecycle-owner"
import { createTaskManager } from "../manager/manager"
import { categoryPlanner } from "../manager/__fixtures__/manager-fakes"
import { createTaskRecordStore } from "../store"
import { ownedTaskState } from "../store/__fixtures__/owned-task-state"
import {
  WritingRunner,
  cleanupIsolationProjects,
  isolatedSpec,
  isolationSettings,
  makeIsolationManager,
  tempGitRepo,
} from "../manager/__fixtures__/isolation-fakes"

afterEach(cleanupIsolationProjects)

describe("Senpi P0-4 & P1-1 task/team atomic isolation", () => {
  test("read-only curated agents skip Atomic isolation even when subagents isolation is enabled", async () => {
    const fixture = tempGitRepo()
    const atomic = await workspaceFixture()
    const runner = new WritingRunner()
    try {
      const { manager, store } = makeIsolationManager({
        fixture,
        runner,
        cwd: atomic.repository,
        atomicWorkspace: {
          service: atomic.service,
          settings: OmoAtomicSettingsSchema.parse({
            enabled: true,
            isolation: { enabled: true, tasks: true, subagents: true },
          }).isolation,
          resolveSource: async () => {
            throw new Error("resolveSource should not be called for read-only curated agents")
          },
          recorder: () => () => undefined,
        },
      })

      // when
      const explore = await manager.start({
        prompt: "search code",
        parent_session_id: "parent-1",
        depth: 1,
        subagent_type: "explore",
      })
      const librarian = await manager.start({
        prompt: "read docs",
        parent_session_id: "parent-1",
        depth: 1,
        subagent_type: "librarian",
      })

      // then
      expect(explore.kind).toBe("started")
      if (explore.kind === "started") {
        expect(store.load(explore.task_id)?.workspace).toBeUndefined()
        expect(runner.startedSpecs[0]?.cwd).toBe(atomic.repository)
      }
      expect(librarian.kind).toBe("started")
      if (librarian.kind === "started") {
        expect(store.load(librarian.task_id)?.workspace).toBeUndefined()
        expect(runner.startedSpecs[1]?.cwd).toBe(atomic.repository)
      }
    } finally {
      await atomic.dispose()
    }
  })

  test("#given subagents isolation is enabled and parent has no assigned intent #when delegating a writing subagent #then it fails closed unless isolated: false is explicitly passed", async () => {
    // given
    const fixture = tempGitRepo()
    const atomic = await workspaceFixture()
    const runner = new WritingRunner()
    try {
      const { manager, store } = makeIsolationManager({
        fixture,
        runner,
        cwd: atomic.repository,
        atomicWorkspace: {
          service: atomic.service,
          settings: OmoAtomicSettingsSchema.parse({
            enabled: true,
            isolation: { enabled: true, tasks: true, subagents: true },
          }).isolation,
          resolveSource: async () => {
            throw new AtomicError("invalid_input", {
              operation: "workspace",
              sideEffectsPossible: false,
              message: "Use atomic_intent author and start before launching an Atomic workspace.",
            })
          },
          recorder: () => () => undefined,
        },
      })

      // when
      const plain = await manager.start({
        prompt: "delegate task",
        parent_session_id: "parent-1",
        depth: 1,
        category: "quick",
      })

      // then
      expect(plain.kind).toBe("start_failed")
      if (plain.kind === "start_failed") {
        expect(plain.failure_kind).toBe("isolation_unavailable")
        expect(plain.error_message).toContain("atomic_intent")
        expect(plain.error_message).toContain("start")
        expect(plain.error_message).toContain("isolated: false")
      }
      expect(runner.startedSpecs).toHaveLength(0)

      // when
      const explicit = await manager.start({
        prompt: "explicit isolated",
        parent_session_id: "parent-1",
        depth: 1,
        category: "quick",
        isolated: true,
      })

      // then
      expect(explicit.kind).toBe("start_failed")
      if (explicit.kind === "start_failed") {
        expect(explicit.failure_kind).toBe("isolation_unavailable")
      }

      // when
      const dag = await manager.startOwned(
        {
          prompt: "dag node",
          parent_session_id: "parent-1",
          depth: 1,
          category: "quick",
          atomicRunId: "run-1",
        },
        { kind: "dag", runId: "run-1" as DagRunId, nodeId: "node-a" as DagNodeId, fingerprint: "fp-1" },
      )

      // then
      expect(dag.kind).toBe("start_failed")
      if (dag.kind === "start_failed") {
        expect(dag.failure_kind).toBe("isolation_unavailable")
      }

      // when
      const member = await manager.start({
        prompt: "team member",
        parent_session_id: "parent-1",
        depth: 1,
        category: "quick",
        team_role: "member",
        atomicTeamWorkspace: true,
      })

      // then
      expect(member.kind).toBe("start_failed")
      if (member.kind === "start_failed") {
        expect(member.failure_kind).toBe("isolation_unavailable")
      }
      expect(runner.startedSpecs).toHaveLength(0)

      // when
      const optOut = await manager.start({
        prompt: "explicit unisolated task",
        parent_session_id: "parent-1",
        depth: 1,
        category: "quick",
        isolated: false,
      })

      // then
      expect(optOut.kind).toBe("started")
      if (optOut.kind === "started") {
        expect(store.load(optOut.task_id)?.workspace).toBeUndefined()
        expect(runner.startedSpecs).toHaveLength(1)
        expect(runner.startedSpecs[0]?.cwd).toBe(atomic.repository)
      }
    } finally {
      await atomic.dispose()
    }
  })

  test("startAtomicRun returns undefined when expectedChildren is 0", async () => {
    const fixture = tempGitRepo()
    const atomic = await workspaceFixture()
    try {
      const { manager } = makeIsolationManager({
        fixture,
        runner: new WritingRunner(),
        cwd: atomic.repository,
        atomicWorkspace: {
          service: atomic.service,
          settings: OmoAtomicSettingsSchema.parse({ enabled: true }).isolation,
          resolveSource: async () => {
            throw new Error("resolveSource should not be called when expectedChildren is 0")
          },
          recorder: () => () => undefined,
        },
      })

      if (manager.startAtomicRun === undefined) throw new Error("the manager exposes no Atomic run service")
      expect(await manager.startAtomicRun("lead-1", "run-0", "teams", 0)).toBeUndefined()
    } finally {
      await atomic.dispose()
    }
  })

  test("endTeamWorkspace integrates healthy resident members disposed via cancel, but skips failed/unstarted ones", async () => {
    const fixture = tempGitRepo()
    const atomic = await workspaceFixture()
    const runner = new WritingRunner()
    runner.childPid = spawnSync(process.execPath, ["-e", "process.exit(0)"]).pid
    const settledCalls: Array<{ id: string; integrated: boolean }> = []
    try {
      const fakeService = {
        ...atomic.service,
        stop: async (id: string, settle: () => Promise<void>) => {
          await settle()
          return await atomic.service.stop(id, async () => undefined)
        },
        integrate: async (id: string): Promise<AtomicWorkspaceDescriptor> => {
          settledCalls.push({ id, integrated: true })
          return await atomic.service.integrate(id)
        },
      }
      const store = createTaskRecordStore(ownedTaskState(fixture.projectDir))
      const manager = createTaskManager({
        store,
        runners: { "in-process": runner, process: runner },
        planner: categoryPlanner(),
        config: isolationSettings(),
        cwd: atomic.repository,
        destruction: {
          destroyResidentTask: async (taskId) => {
            store.mutate(taskId, (rec) => ({ ...rec, residency_state: "disposed" }))
            manager.forget(taskId, { path: "end" })
          },
        },
        atomicWorkspace: {
          service: fakeService,
          settings: OmoAtomicSettingsSchema.parse({
            enabled: true,
            isolation: { enabled: true, teams: true, tasks: false },
          }).isolation,
          resolveSource: async () => ({ cwd: atomic.repository, intent: atomic.intent }),
          recorder: () => () => undefined,
          verifyMemberRecording: async () => undefined,
        },
      })

      if (manager.startAtomicRun === undefined || manager.finishAtomicRun === undefined)
        throw new Error("the manager exposes no Atomic run service")
      if (manager.endTeamWorkspace === undefined) throw new Error("the manager exposes no team workspace teardown")
      const runView = await manager.startAtomicRun("lead-session", "team-run-1", "teams", 2)
      expect(runView).toBeDefined()

      const healthy = await manager.start(
        isolatedSpec({
          name: "team-healthy",
          parent_session_id: "lead-session",
          team_role: "member",
          atomicTeamWorkspace: true,
          team_run_id: "team-run-1",
        }),
      )
      expect(healthy.kind).toBe("started")
      if (healthy.kind !== "started") throw new Error("expected healthy start")

      const failed = await manager.start(
        isolatedSpec({
          name: "team-failed",
          parent_session_id: "lead-session",
          team_role: "member",
          atomicTeamWorkspace: true,
          team_run_id: "team-run-1",
        }),
      )
      expect(failed.kind).toBe("started")
      if (failed.kind !== "started") throw new Error("expected failed start")

      // Mark one as healthy resident that gets cancelled (simulating cancelTask during deleteTeam/shutdown),
      // and the other as having a failure_kind.
      const descriptorOf = (taskId: string) => {
        const workspace = store.load(taskId)?.workspace
        if (workspace === undefined) throw new Error(`task ${taskId} has no workspace`)
        return workspace.descriptor
      }
      const healthyDesc = descriptorOf(healthy.task_id)
      const failedDesc = descriptorOf(failed.task_id)
      await atomic.writeChange(healthyDesc.workspace_id, store.load(healthy.task_id)?.child_session_id)
      await atomic.writeChange(failedDesc.workspace_id, store.load(failed.task_id)?.child_session_id)

      store.mutate(healthy.task_id, (rec) => ({
        ...rec,
        status: "cancelled",
        started_at: new Date().toISOString(),
        residency_state: "disposed",
      }))
      store.mutate(failed.task_id, (rec) => ({
        ...rec,
        status: "cancelled",
        started_at: new Date().toISOString(),
        failure_kind: "child-turn-failed",
        residency_state: "disposed",
      }))
      // Clear live handles so endTeamWorkspace sees resident handle gone
      manager.forget(healthy.task_id, { path: "end" })
      manager.forget(failed.task_id, { path: "end" })

      await manager.endTeamWorkspace(healthy.task_id)
      await manager.endTeamWorkspace(failed.task_id)

      expect(settledCalls).toEqual([{ id: healthyDesc.workspace_id, integrated: true }])

      // Also verify finishAtomicRun works with kind: "teams" even when isolation.tasks is false
      const finished = await manager.finishAtomicRun({
        sessionId: "lead-session",
        runId: "team-run-1",
        workspaces: [healthyDesc.workspace_id],
        kind: "teams",
      })
      expect(finished).toBe("manual")
    } finally {
      await atomic.dispose()
    }
  })

  test("#given isolation.promotion is on_success #when startAtomicRun starts a teams run #then createRun receives promotion on_success", async () => {
    // given
    const fixture = tempGitRepo()
    const atomic = await workspaceFixture()
    const createRunCalls: Array<Parameters<typeof atomic.service.createRun>[0]> = []
    try {
      const { manager } = makeIsolationManager({
        fixture,
        runner: new WritingRunner(),
        cwd: atomic.repository,
        atomicWorkspace: {
          service: {
            ...atomic.service,
            createRun: async (request) => {
              createRunCalls.push(request)
              return await atomic.service.createRun(request)
            },
          },
          settings: OmoAtomicSettingsSchema.parse({
            enabled: true,
            isolation: { enabled: true, teams: true, tasks: false, promotion: "on_success" },
          }).isolation,
          resolveSource: async () => ({ cwd: atomic.repository, intent: atomic.intent }),
          recorder: () => () => undefined,
        },
      })
      if (manager.startAtomicRun === undefined) throw new Error("the manager exposes no Atomic run service")

      // when
      const runView = await manager.startAtomicRun("lead-1", "team-auto-promote", "teams", 2)

      // then
      expect(runView).toBe("omo-run-team-auto-promote")
      expect(createRunCalls).toHaveLength(1)
      expect(createRunCalls[0]?.promotion).toBe("on_success")
    } finally {
      await atomic.dispose()
    }
  })

  test("#given atomicAllocationOwner and legacy remediate owners #when checking workspace ownership #then both match their lead and reject others", () => {
    // given
    const lead = "lead-session"
    const allocated = atomicAllocationOwner(lead)
    const legacyRemediate = `${lead}:remediate:11111111-2222-4333-8444-555555555555`
    const malformedRemediate = `${lead}:remediate:not-a-uuid`

    // when / then
    expect(ownsAtomicTaskWorkspace(lead, allocated)).toBe(true)
    expect(ownsAtomicTaskWorkspace(lead, legacyRemediate)).toBe(true)
    expect(ownsAtomicTaskWorkspace("other-lead", allocated)).toBe(false)
    expect(ownsAtomicTaskWorkspace("other-lead", legacyRemediate)).toBe(false)
    expect(ownsAtomicTaskWorkspace(lead, malformedRemediate)).toBe(false)
  })

  test("#given an isolated single task with promotion on_success #when the task succeeds and promotes #then cleanup runs automatically for the promoted workspace", async () => {
    // given
    const fixture = tempGitRepo()
    const atomic = await workspaceFixture()
    const runner = new WritingRunner()
    const cleaned: string[] = []
    try {
      const { manager, store } = makeIsolationManager({
        fixture,
        runner,
        cwd: atomic.repository,
        atomicWorkspace: {
          service: {
            ...atomic.service,
            cleanup: async (id: string) => {
              cleaned.push(id)
              return await atomic.service.cleanup(id)
            },
          },
          settings: OmoAtomicSettingsSchema.parse({
            enabled: true,
            isolation: { enabled: true, tasks: true, subagents: true, promotion: "on_success" },
          }).isolation,
          resolveSource: async () => ({ cwd: atomic.repository, intent: atomic.intent }),
          recorder: () => () => undefined,
        },
      })

      // when
      const started = await manager.start(isolatedSpec({ name: "auto-clean", parent_session_id: "parent-1" }))
      expect(started.kind).toBe("started")
      if (started.kind !== "started") throw new Error("expected task to start")
      const workspaceId = store.load(started.task_id)?.workspace?.descriptor.workspace_id
      if (workspaceId === undefined) throw new Error("expected atomic workspace descriptor")
      await atomic.writeChange(workspaceId, store.load(started.task_id)?.child_session_id)
      runner.settle(started.task_id, { status: "completed", finalResponse: "done" })
      await manager.waitFor(started.task_id)

      // then
      expect(cleaned).toEqual([workspaceId])
    } finally {
      await atomic.dispose()
    }
  })

  test("#given an isolated single task with promotion on_success #when Atomic 0.23 audit blocks promotion #then workspace is retained without cleanup and audit summary is persisted and surfaced", async () => {
    // given
    const fixture = tempGitRepo()
    const baseIsolation = OmoAtomicSettingsSchema.parse({ enabled: true }).isolation
    const auditIsolation = {
      ...baseIsolation,
      enabled: true,
      tasks: true,
      subagents: true,
      promotion: "on_success" as const,
      audit: { enabled: true, block_on: "medium" as const },
    }
    const atomic = await workspaceFixture({
      version: { major: 0, minor: 23, patch: 0, text: "0.23.0" },
      isolation: auditIsolation,
    })
    atomic.faults.reviewReport = JSON.parse(readFixture("review-from-to-json.txt", "0.23"))
    const runner = new WritingRunner()
    const cleaned: string[] = []
    try {
      const { manager, store } = makeIsolationManager({
        fixture,
        runner,
        cwd: atomic.repository,
        atomicWorkspace: {
          service: {
            ...atomic.service,
            cleanup: async (id: string) => {
              cleaned.push(id)
              return await atomic.service.cleanup(id)
            },
          },
          settings: auditIsolation,
          resolveSource: async () => ({ cwd: atomic.repository, intent: atomic.intent }),
          recorder: () => () => undefined,
        },
      })

      // when
      const started = await manager.start(isolatedSpec({ name: "audit-blocked-task", parent_session_id: "parent-1" }))
      expect(started.kind).toBe("started")
      if (started.kind !== "started") throw new Error("expected task to start")
      const workspaceId = store.load(started.task_id)?.workspace?.descriptor.workspace_id
      if (workspaceId === undefined) throw new Error("expected atomic workspace descriptor")
      await atomic.writeChange(workspaceId, store.load(started.task_id)?.child_session_id)
      runner.settle(started.task_id, { status: "completed", finalResponse: "done" })
      const settled = await manager.waitFor(started.task_id)

      // then: workspace retained, no cleanup, audit summary persisted on disk and surfaced on summary/snapshot
      expect(cleaned).toEqual([])
      expect(settled.workspace?.descriptor.phase).toBe("stopped")
      expect(settled.workspace?.descriptor.retained_reason).toBe("review_blocked")
      expect(settled.workspace?.descriptor.triage_code).toBe("AUDIT_BLOCKED")
      expect(settled.workspace?.audit_summary).toMatchObject({
        blocked: true,
        blockOn: "medium",
        totalFindings: 1,
      })
      const reloaded = store.load(started.task_id)
      expect(reloaded?.workspace?.audit_summary).toMatchObject({
        blocked: true,
        blockOn: "medium",
        totalFindings: 1,
      })
      expect(recordSummary(settled)).toMatchObject({
        workspace_id: workspaceId,
        atomic_triage_code: "AUDIT_BLOCKED",
        atomic_audit_summary: { blocked: true, blockOn: "medium", totalFindings: 1 },
      })
      expect(buildTaskSnapshot(settled, fixture.projectDir, Date.now())).toMatchObject({
        workspace_id: workspaceId,
        atomic_triage_code: "AUDIT_BLOCKED",
        atomic_audit_summary: { blocked: true, blockOn: "medium", totalFindings: 1 },
      })
    } finally {
      await atomic.dispose()
    }
  })
})
