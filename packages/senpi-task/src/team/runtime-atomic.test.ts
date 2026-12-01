import { afterEach, describe, expect, test } from "bun:test"
import type { AtomicWorkspaceDescriptor } from "@oh-my-opencode/atomic-core"

import { normalizeSenpiTeamSpec } from "./normalize"
import { createTeam, deleteTeam } from "./runtime"
import {
  FakeDestruction,
  FakeTeamManager,
  cleanupTeamRuntimeTmp,
  stateDirConfig,
  taskSettings,
  tempProjectDir,
} from "./__fixtures__/runtime-fakes"

afterEach(() => {
  cleanupTeamRuntimeTmp()
})

describe("team runtime atomic teardown", () => {
  test("createTeam does not call startAtomicRun when 0 worktree members exist", async () => {
    const stateDir = stateDirConfig(tempProjectDir())
    const settings = taskSettings()
    const base = new FakeTeamManager()
    const startAtomicCalls: number[] = []
    const manager = Object.assign(base, {
      atomicTeamIsolation: async () => true,
      startAtomicRun: async (
        _sessionId: string,
        _runId: string,
        _kind: "tasks" | "teams",
        expectedChildren: number,
      ) => {
        startAtomicCalls.push(expectedChildren)
        return "run-view"
      },
    })
    const spec = normalizeSenpiTeamSpec(
      { members: [{ name: "alpha", kind: "category", category: "quick", prompt: "a" }] },
      "squad",
    )

    const created = await createTeam(spec, "project", {
      manager,
      stateDir,
      taskSettings: settings,
      leadSessionId: "lead-session",
      spawnDepth: 1,
    })

    expect(startAtomicCalls).toEqual([])
    expect(created.runtimeState.atomic_run_view).toBeUndefined()
  })

  test("deleteTeam calls finishAtomicRun when atomic_run_view is set", async () => {
    const stateDir = stateDirConfig(tempProjectDir())
    const settings = taskSettings()
    const base = new FakeTeamManager()
    const descriptor: AtomicWorkspaceDescriptor = {
      schema_version: 1,
      provider: "atomic",
      lease_seconds: 60,
      base_state: "initial",
      operation_id: "operation-1",
      workspace_id: "atomic-0123456789abcdef0123456789abcdef",
      view: "atomic-0123456789abcdef0123456789abcdef",
      source_view: "dev",
      target_view: "dev",
      repository_root: "/repo",
      base_dir: "/tmp/wt/atomic-0123456789abcdef0123456789abcdef",
      sandbox_dir: "/tmp/wt/atomic-0123456789abcdef0123456789abcdef/tree",
      relative_cwd: ".",
      executor: "pi",
      session_id: "lead-session:team:1",
      work_item: "urn:atomic:intent:01TEST",
      phase: "running",
      lifecycle_ended: false,
      owner: { host: { pid: process.pid } },
      owner_marker_hash: "hash",
    }
    const finishCalls: Array<{ sessionId: string; runId: string; workspaces: readonly string[]; kind?: string }> = []
    const endedWorkspaces: string[] = []
    const manager = Object.assign(base, {
      atomicTeamIsolation: async () => true,
      startAtomicRun: async (_sessionId: string, runId: string) => `run-${runId}`,
      endTeamWorkspace: async (taskId: string) => {
        endedWorkspaces.push(taskId)
      },
      finishAtomicRun: async (run: {
        readonly sessionId: string
        readonly runId: string
        readonly workspaces: readonly string[]
        readonly kind?: "tasks" | "teams"
      }) => {
        finishCalls.push(run)
        return "manual" as const
      },
    })
    const spec = normalizeSenpiTeamSpec(
      { members: [{ name: "alpha", kind: "category", category: "quick", prompt: "a", worktreePath: "/tmp/wt" }] },
      "squad",
    )

    const created = await createTeam(spec, "project", {
      manager,
      stateDir,
      taskSettings: settings,
      leadSessionId: "lead-session",
      spawnDepth: 1,
    })
    // Simulate member atomic_workspace persisted in state & task record
    await manager.start({
      prompt: "ignored",
      parent_session_id: "lead-session",
      depth: 1,
    })
    const alphaTaskId = created.memberTaskIds.alpha
    if (alphaTaskId === undefined) throw new Error("alpha member task was not created")
    const alphaRec = manager.get(alphaTaskId)
    if (alphaRec === undefined) throw new Error("alpha member task record is missing")
    Object.assign(alphaRec, {
      workspace: {
        provider: "atomic",
        descriptor,
        apply: true,
        promotion: "manual",
      },
    })

    await deleteTeam(created.runtimeState.teamRunId, {
      manager,
      destruction: new FakeDestruction(),
      stateDir,
      taskSettings: settings,
    })

    expect(finishCalls).toEqual([
      {
        sessionId: "lead-session",
        runId: created.runtimeState.teamRunId,
        workspaces: [descriptor.workspace_id],
        kind: "teams",
      },
    ])
  })

  test("#given createTeam rolls back on member sidecar failure #when atomic_run_view was created #then discardAtomicRun cleans up the run view", async () => {
    // given
    const stateDir = stateDirConfig(tempProjectDir())
    const settings = taskSettings()
    const base = new FakeTeamManager()
    const discarded: Array<{
      readonly sessionId: string
      readonly runId: string
      readonly kind?: "tasks" | "teams"
      readonly workspaceIds?: readonly string[]
      readonly preserveRunView?: boolean
    }> = []
    let startedRunId: string | undefined
    const manager = Object.assign(base, {
      atomicTeamIsolation: async () => true,
      startAtomicRun: async (_sessionId: string, runId: string) => {
        startedRunId = runId
        return `omo-run-${runId}`
      },
      discardAtomicRun: async (run: {
        readonly sessionId: string
        readonly runId: string
        readonly kind?: "tasks" | "teams"
        readonly workspaceIds?: readonly string[]
        readonly preserveRunView?: boolean
      }) => {
        discarded.push(run)
      },
    })
    const spec = normalizeSenpiTeamSpec(
      { members: [{ name: "alpha", kind: "category", category: "quick", prompt: "a", worktreePath: "/tmp/wt" }] },
      "squad",
    )

    // when
    await expect(
      createTeam(spec, "project", {
        manager,
        stateDir,
        taskSettings: settings,
        leadSessionId: "lead-session",
        spawnDepth: 1,
        writeMemberMap: async () => {
          throw new Error("disk full")
        },
      }),
    ).rejects.toThrow("sidecar write failed")

    // then
    expect(startedRunId).toBeDefined()
    expect(discarded).toEqual([
      {
        sessionId: "lead-session",
        runId: startedRunId as string,
        kind: "teams",
        workspaceIds: [],
        preserveRunView: false,
      },
    ])
  })

  test("#given deleteTeam runs on a team with an atomic_run_view and 0 member workspaces #then discardAtomicRun cleans up the empty run view", async () => {
    // given
    const stateDir = stateDirConfig(tempProjectDir())
    const settings = taskSettings()
    const base = new FakeTeamManager()
    const discarded: Array<{
      readonly sessionId: string
      readonly runId: string
      readonly kind?: "tasks" | "teams"
      readonly workspaceIds?: readonly string[]
      readonly preserveRunView?: boolean
    }> = []
    const finishCalls: unknown[] = []
    const manager = Object.assign(base, {
      atomicTeamIsolation: async () => true,
      startAtomicRun: async (_sessionId: string, runId: string) => `run-${runId}`,
      endTeamWorkspace: async () => {},
      finishAtomicRun: async (run: unknown) => {
        finishCalls.push(run)
        return "manual" as const
      },
      discardAtomicRun: async (run: {
        readonly sessionId: string
        readonly runId: string
        readonly kind?: "tasks" | "teams"
        readonly workspaceIds?: readonly string[]
        readonly preserveRunView?: boolean
      }) => {
        discarded.push(run)
      },
    })
    const spec = normalizeSenpiTeamSpec(
      { members: [{ name: "alpha", kind: "category", category: "quick", prompt: "a", worktreePath: "/tmp/wt" }] },
      "squad",
    )
    const created = await createTeam(spec, "project", {
      manager,
      stateDir,
      taskSettings: settings,
      leadSessionId: "lead-session",
      spawnDepth: 1,
    })

    // when: delete without any member acquiring an atomic workspace
    await deleteTeam(created.runtimeState.teamRunId, {
      manager,
      destruction: new FakeDestruction(),
      stateDir,
      taskSettings: settings,
    })

    // then
    expect(finishCalls).toEqual([])
    expect(discarded).toEqual([
      {
        sessionId: "lead-session",
        runId: created.runtimeState.teamRunId,
        kind: "teams",
        workspaceIds: [],
        preserveRunView: false,
      },
    ])
  })
})
