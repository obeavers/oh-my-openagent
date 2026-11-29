import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import { basename, dirname, join } from "node:path"

import { buildCompletionDetails, completionMessageLines } from "../completion"
import { workspaceFixture } from "../../../atomic-core/src/workspace-test-fixture"
import { createIsolationRuntime } from "../isolation"
import { ownsAtomicTaskWorkspace } from "../isolation/workspace-lifecycle-owner"
import type { DagNodeId, DagRunId } from "../dag/types"
import { recordDetails } from "../tools/task/result-details"
import {
  WritingRunner,
  cleanupIsolationProjects,
  isolatedSpec,
  isolationSettings,
  makeIsolationManager,
  tempGitRepo,
} from "./__fixtures__/isolation-fakes"
import { flush } from "./__fixtures__/manager-fakes"

afterEach(cleanupIsolationProjects)

async function startAndSettle(manager: ReturnType<typeof makeIsolationManager>["manager"], spec = isolatedSpec()) {
  const started = await manager.start(spec)
  expect(started.kind).toBe("started")
  if (started.kind !== "started") throw new Error("spawn refused")
  return started
}

describe("isolated child spawn", () => {
  test("keeps both Atomic team member lifecycles active under one lead", async () => {
    // given
    const fixture = tempGitRepo()
    const atomic = await workspaceFixture()
    const lead = "lead-session"
    try {
      const { manager, store } = makeIsolationManager({
        fixture,
        runner: new WritingRunner(),
        cwd: atomic.repository,
        atomicWorkspace: {
          service: atomic.service,
          settings: {
            enabled: true,
            tasks: true,
            subagents: true,
            teams: true,
            lease_seconds: 3600,
            timeout_ms: 30_000,
            promotion: "manual",
          },
          resolveSource: async () => ({ cwd: atomic.repository, intent: atomic.intent }),
          recorder: () => () => undefined,
        },
      })
      // when
      const started = await Promise.all(
        ["member-a", "member-b"].map((name) =>
          startAndSettle(
            manager,
            isolatedSpec({
              name,
              parent_session_id: lead,
              atomicTeamWorkspace: true,
              team_role: "member",
            }),
          ),
        ),
      )
      const status = await atomic.client.lifecycleStatus({ cwd: atomic.repository })
      // then
      const descriptors = started.map(({ task_id }) => {
        const descriptor = store.load(task_id)?.workspace?.descriptor
        if (descriptor === undefined) throw new Error("Missing allocated member workspace")
        return descriptor
      })
      expect(new Set(descriptors.map((descriptor) => descriptor.session_id)).size).toBe(2)
      expect(new Set(descriptors.map((descriptor) => descriptor.lifecycle_run_id)).size).toBe(2)
      for (const descriptor of descriptors) {
        expect(descriptor.session_id).not.toBe(lead)
        expect(ownsAtomicTaskWorkspace(lead, descriptor.session_id)).toBe(true)
        expect(ownsAtomicTaskWorkspace("another-lead", descriptor.session_id)).toBe(false)
        expect(status.lifecycles).toContainEqual(
          expect.objectContaining({
            run_id: descriptor.lifecycle_run_id,
            owner_session_id: descriptor.session_id,
          }),
        )
      }
    } finally {
      await atomic.dispose()
    }
  })
  test.each([
    { apply: true, outcome: "completed", expected: "promoted" },
    { apply: false, outcome: "completed", expected: "stopped" },
    { apply: true, outcome: "cancelled", expected: "stopped" },
  ] as const)(
    "#given Atomic isolation and apply=$apply #when a task ends $outcome #then its workspace is $expected without Git isolation",
    async ({ apply, outcome, expected }) => {
      // given
      const fixture = tempGitRepo()
      const atomic = await workspaceFixture()
      try {
        const cwd = join(atomic.repository, "nested")
        mkdirSync(cwd)
        const runner = new WritingRunner()
        const legacy = createIsolationRuntime({ homeDir: fixture.homeDir })
        const calls: string[] = []
        const { manager, store } = makeIsolationManager({
          fixture,
          runner,
          cwd,
          isolation: {
            ...legacy,
            async captureBaseline(...args) {
              calls.push("baseline")
              return legacy.captureBaseline(...args)
            },
            async ensure(...args) {
              calls.push("ensure")
              return legacy.ensure(...args)
            },
            async captureDelta(...args) {
              calls.push("delta")
              return legacy.captureDelta(...args)
            },
            async merge(...args) {
              calls.push("merge")
              return legacy.merge(...args)
            },
          },
          atomicWorkspace: {
            service: atomic.service,
            settings: {
              enabled: true,
              tasks: true,
              subagents: true,
              teams: true,
              lease_seconds: 3600,
              timeout_ms: 30_000,
              promotion: "on_success",
            },
            resolveSource: async () => ({ cwd, intent: atomic.intent }),
            recorder: () => () => undefined,
          },
        })
        const started = await startAndSettle(manager, isolatedSpec({ apply, isolated: undefined }))
        const descriptor = store.load(started.task_id)?.workspace?.descriptor
        if (descriptor === undefined) throw new Error("Missing persisted workspace")
        await atomic.writeChange(descriptor.workspace_id, store.load(started.task_id)?.child_session_id)
        const wait = manager.waitFor(started.task_id)
        // when
        runner.settle(
          started.task_id,
          outcome === "completed" ? { status: outcome, finalResponse: "done" } : { status: outcome },
        )
        const terminal = await wait
        // then
        expect(calls).toEqual([])
        expect(terminal.isolation).toBeUndefined()
        expect(terminal.workspace?.descriptor.phase).toBe(expected)
        expect(runner.startedSpecs[0]?.cwd).toBe(join(descriptor.sandbox_dir, "nested"))
        expect(existsSync(join(descriptor.sandbox_dir, "turn.txt"))).toBe(true)
        expect(existsSync(join(atomic.repository, "turn.txt"))).toBe(expected === "promoted")
      } finally {
        await atomic.dispose()
      }
    },
  )
  test("#given an isolated child that writes a file #when it completes #then the write lands in the parent checkout and the clone is gone", async () => {
    const fixture = tempGitRepo()
    const runner = new WritingRunner([{ path: "a.txt", content: "from the child\n" }])
    const { manager, store } = makeIsolationManager({ fixture, runner })

    const started = await startAndSettle(manager)
    const spawned = runner.startedSpecs[0]
    expect(spawned?.cwd).not.toBe(fixture.repoRoot)
    expect(existsSync(join(fixture.repoRoot, "a.txt"))).toBe(false)

    const terminal = manager.waitFor(started.task_id)
    runner.settle(started.task_id, { status: "completed", finalResponse: "done" })
    const record = await terminal

    expect(readFileSync(join(fixture.repoRoot, "a.txt"), "utf8")).toBe("from the child\n")
    expect(record.isolation?.merge_result?.kind).toBe("applied")
    expect(record.isolation?.merge_result?.changesApplied).toBe(true)
    expect(typeof record.isolation?.merge_result?.duration_ms).toBe("number")
    expect(existsSync(record.isolation?.base_dir ?? "")).toBe(false)
    expect(store.load(started.task_id)?.isolation?.merge_result?.kind).toBe("applied")
  })

  test("#given a completed isolated child #when the completion notification is built #then its details and rendered line carry the isolation outcome", async () => {
    const fixture = tempGitRepo()
    const runner = new WritingRunner([{ path: "a.txt", content: "child\n" }])
    const { manager } = makeIsolationManager({ fixture, runner })
    const started = await startAndSettle(manager)
    const terminal = manager.waitFor(started.task_id)
    runner.settle(started.task_id, { status: "completed", finalResponse: "done" })
    const record = await terminal

    const details = buildCompletionDetails(record)
    expect(details.isolation?.kind).toBe("applied")
    expect(details.isolation?.changes_applied).toBe(true)
    expect(details.isolation?.backend.length).toBeGreaterThan(0)
    expect((details.isolation?.summary_path ?? "").length).toBeGreaterThan(0)
    expect(completionMessageLines([details]).join("\n")).toContain(
      `isolation: applied via ${details.isolation?.backend}`,
    )

    const toolDetails = recordDetails(record, "spawn")
    expect(toolDetails.isolation?.kind).toBe("applied")
    expect(toolDetails.isolation?.files_changed).toBeGreaterThan(0)
  })

  test("#given the parent edited the same file during the run #when the child completes #then nothing is applied and the workspace is retained beside its patch", async () => {
    const fixture = tempGitRepo()
    const runner = new WritingRunner([{ path: "seed.txt", content: "child edit\n" }])
    const { manager } = makeIsolationManager({ fixture, runner })
    const started = await startAndSettle(manager)
    writeFileSync(join(fixture.repoRoot, "seed.txt"), "parent edit\n")

    const terminal = manager.waitFor(started.task_id)
    runner.settle(started.task_id, { status: "completed", finalResponse: "done" })
    const record = await terminal

    expect(record.isolation?.merge_result?.kind).toBe("not-applied")
    expect(record.isolation?.merge_result?.changesApplied).toBe(false)
    expect(readFileSync(join(fixture.repoRoot, "seed.txt"), "utf8")).toBe("parent edit\n")
    expect(existsSync(record.isolation?.merge_result?.patchPath ?? "")).toBe(true)
    const base = record.isolation?.base_dir ?? ""
    const siblings = readdirSync(dirname(base))
    expect(siblings.some((entry) => entry.startsWith(`${basename(base)}.retained-`))).toBe(true)
  })

  test("#given an isolated child that is cancelled #when it settles #then the delta is retained as artifacts and nothing is merged", async () => {
    const fixture = tempGitRepo()
    const runner = new WritingRunner([{ path: "a.txt", content: "abandoned\n" }])
    const { manager } = makeIsolationManager({ fixture, runner })
    const started = await startAndSettle(manager)

    const terminal = manager.waitFor(started.task_id)
    runner.settle(started.task_id, { status: "cancelled" })
    const record = await terminal

    expect(record.status).toBe("cancelled")
    expect(record.isolation?.merge_result?.kind).toBe("retained")
    expect(record.isolation?.merge_result?.changesApplied).toBe(false)
    expect(existsSync(join(fixture.repoRoot, "a.txt"))).toBe(false)
    expect(existsSync(record.isolation?.merge_result?.patchPath ?? "")).toBe(true)
  })

  test("#given an isolated child that errors #when it settles #then the delta is retained and never merged", async () => {
    const fixture = tempGitRepo()
    const runner = new WritingRunner([{ path: "a.txt", content: "half done\n" }])
    const { manager } = makeIsolationManager({ fixture, runner })
    const started = await startAndSettle(manager)

    const terminal = manager.waitFor(started.task_id)
    runner.settle(started.task_id, { status: "error", failure: { kind: "child-turn-failed", message: "boom" } })
    const record = await terminal

    expect(record.status).toBe("error")
    expect(record.isolation?.merge_result?.kind).toBe("retained")
    expect(existsSync(join(fixture.repoRoot, "a.txt"))).toBe(false)
  })

  test("#given task.isolation.enabled #when a child spawns without the parameter #then it is isolated, and an explicit isolated:false overrides it", async () => {
    const fixture = tempGitRepo()
    const runner = new WritingRunner()
    const { manager } = makeIsolationManager({
      fixture,
      runner,
      config: isolationSettings({ isolation: { enabled: true } }),
    })

    const inherited = await manager.start({ prompt: "p", parent_session_id: "parent-1", depth: 1, category: "quick" })
    expect(inherited.kind).toBe("started")
    expect(runner.startedSpecs[0]?.cwd).not.toBe(fixture.repoRoot)

    const overridden = await manager.start({
      prompt: "p",
      parent_session_id: "parent-1",
      depth: 1,
      category: "quick",
      isolated: false,
    })
    expect(overridden.kind).toBe("started")
    expect(runner.startedSpecs[1]?.cwd).toBe(fixture.repoRoot)
    if (overridden.kind === "started") expect(manager.get(overridden.task_id)?.isolation).toBeUndefined()
  })

  test("#given a cwd that is not a git checkout #when an isolated child is requested #then the spawn is refused typed, no record stays running and the lease is released", async () => {
    const fixture = tempGitRepo()
    const runner = new WritingRunner()
    const { manager, store } = makeIsolationManager({
      fixture,
      runner,
      cwd: fixture.projectDir,
      config: isolationSettings({ default_concurrency: 1 }),
    })

    const refused = await manager.start(isolatedSpec())
    expect(refused.kind).toBe("start_failed")
    if (refused.kind !== "start_failed") throw new Error("expected a refusal")
    expect(refused.failure_kind).toBe("isolation_unavailable")
    expect(refused.error_message).toContain("not a git checkout")
    expect(runner.startedSpecs).toHaveLength(0)
    await flush()
    expect(store.list().records.every((record) => record.status !== "running")).toBe(true)

    const next = await manager.start({ prompt: "p", parent_session_id: "parent-1", depth: 1, category: "quick" })
    expect(next.kind).toBe("started")
    if (next.kind === "started") expect(next.status).toBe("running")
  })

  test("#given task.isolation.enabled #when a DAG node spawns through the manager #then the node runs in a clone without any per-node field", async () => {
    const fixture = tempGitRepo()
    const runner = new WritingRunner()
    const { manager, store } = makeIsolationManager({
      fixture,
      runner,
      config: isolationSettings({ isolation: { enabled: true } }),
    })

    const started = await manager.startOwned(
      { prompt: "node work", parent_session_id: "parent-1", depth: 1, category: "quick" },
      { kind: "dag", runId: "run-1" as DagRunId, nodeId: "node-a" as DagNodeId, fingerprint: "fp-1" },
    )

    expect(started.kind).toBe("started")
    if (started.kind !== "started") throw new Error("node spawn refused")
    expect(runner.startedSpecs[0]?.cwd).not.toBe(fixture.repoRoot)
    expect(store.load(started.task_id)?.spawn_spec?.cwd).toBe(store.load(started.task_id)?.isolation?.merged_dir)
  })

  test("#given a spawned isolated child #when its spawn spec is persisted #then the clone is recorded for a later rebuild and the baseline is on disk", async () => {
    const fixture = tempGitRepo()
    const runner = new WritingRunner()
    const { manager, store } = makeIsolationManager({ fixture, runner })
    const started = await startAndSettle(manager)
    const record = store.load(started.task_id)

    expect(record?.spawn_spec?.cwd).toBe(record?.isolation?.merged_dir)
    expect(record?.isolation?.mode).toBe("patch")
    expect(record?.isolation?.apply).toBe(true)
    expect(existsSync(join(store.stateDir, "isolation", started.task_id, "baseline.json"))).toBe(true)
  })
})
