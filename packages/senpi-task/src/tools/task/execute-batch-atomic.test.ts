import { describe, expect, test } from "bun:test"
import type { AtomicWorkspaceDescriptor } from "@oh-my-opencode/atomic-core"
import type { TaskRecord } from "../../state"
import { createFakeManager, CTX, makeDeps, makeRecord } from "./__fixtures__/task-tool-fakes"
import { buildTaskExecute } from "./execute"

function integratedDescriptor(id: string, runId: string): AtomicWorkspaceDescriptor {
  return {
    schema_version: 1,
    provider: "atomic",
    workspace_id: id,
    repository_root: "/repo",
    source_view: "dev",
    view: id,
    target_view: `omo-run-${runId}`,
    base_dir: "/tmp/atomic-workspaces",
    sandbox_dir: `/tmp/${id}`,
    relative_cwd: ".",
    owner: { host: { pid: process.pid } },
    session_id: "parent-session-1:alloc",
    executor: "pi",
    work_item: "intent-1",
    lease_seconds: 300,
    lifecycle_ended: true,
    base_state: "A".repeat(52),
    run_id: runId,
    phase: "integrated",
    operation_id: "00000000-0000-4000-8000-000000000001",
    integrated_generation: "B".repeat(52),
  }
}

describe("executeBatch Atomic parallel run views", () => {
  test("#given a foreground batch with two writing tasks and one read-only task #when all succeed #then writing children share an omo-run-batch view and finishAtomicRun promotes once", async () => {
    // given
    const startedRuns: Array<{ sessionId: string; runId: string; kind: string; expectedChildren: number }> = []
    const finishedRuns: Array<{ sessionId: string; runId: string; workspaces: readonly string[]; kind?: string }> = []
    const discardedRuns: unknown[] = []
    const specs: Array<{ atomicRunId?: string; subagent_type?: string }> = []
    const records = new Map<string, TaskRecord>()
    let nextId = 0

    const manager = createFakeManager({
      start: async (spec) => {
        nextId += 1
        const taskId = `task-${nextId}`
        specs.push({ atomicRunId: spec.atomicRunId, subagent_type: spec.subagent_type })
        const descriptor =
          spec.atomicRunId === undefined
            ? undefined
            : integratedDescriptor(`atomic-${String(nextId).padStart(32, "0")}`, spec.atomicRunId)
        records.set(
          taskId,
          makeRecord({
            task_id: taskId,
            name: spec.name ?? taskId,
            status: "completed",
            residency_state: "disposed",
            final_response: `done-${nextId}`,
            ...(descriptor === undefined
              ? {}
              : {
                  workspace: { provider: "atomic" as const, descriptor, apply: true, promotion: "on_success" as const },
                }),
          }),
        )
        return { kind: "started", task_id: taskId, run_epoch: 1, name: spec.name ?? taskId, status: "running" }
      },
      get: (taskId) => records.get(taskId),
      waitFor: async (taskId) => {
        const record = records.get(taskId)
        if (record === undefined) throw new Error(`missing record ${taskId}`)
        return record
      },
      startAtomicRun: async (sessionId, runId, kind, expectedChildren) => {
        startedRuns.push({ sessionId, runId, kind, expectedChildren })
        return `omo-run-${runId}`
      },
      finishAtomicRun: async (run) => {
        finishedRuns.push(run)
        return "promoted" as const
      },
      discardAtomicRun: async (run) => {
        discardedRuns.push(run)
      },
    })

    const execute = buildTaskExecute(makeDeps(manager))

    // when
    const res = await execute(
      "tc-batch-1",
      {
        tasks: [
          { category: "quick", prompt: "write file A", description: "write A" },
          { subagent_type: "explore", prompt: "read files", description: "read only" },
          { category: "quick", prompt: "write file B", description: "write B" },
        ],
      },
      undefined,
      undefined,
      CTX,
    )

    // then
    expect(startedRuns).toHaveLength(1)
    expect(startedRuns[0]?.runId).toMatch(/^batch-/)
    expect(startedRuns[0]?.kind).toBe("tasks")
    expect(startedRuns[0]?.expectedChildren).toBe(2)
    const runId = startedRuns[0]?.runId
    expect(runId).toBeDefined()
    expect(specs[0]?.atomicRunId).toBe(runId)
    expect(specs[1]?.atomicRunId).toBeUndefined()
    expect(specs[2]?.atomicRunId).toBe(runId)
    expect(finishedRuns).toHaveLength(1)
    expect(finishedRuns[0]?.runId).toBe(runId)
    expect(finishedRuns[0]?.workspaces).toHaveLength(2)
    expect(discardedRuns).toHaveLength(0)
    expect(res.details.atomic_run_id).toBe(runId)
    expect(res.details.atomic_run_view).toBe(`omo-run-${runId}`)
    expect(res.details.atomic_promotion).toBe("promoted")
  })

  test("#given a foreground batch where one writing child fails after another integrated #when batch finishes #then run view is preserved for review instead of promoting", async () => {
    // given
    const finishedRuns: unknown[] = []
    const discardedRuns: Array<{ runId: string; preserveRunView?: boolean; workspaceIds?: readonly string[] }> = []
    const records = new Map<string, TaskRecord>()
    let nextId = 0

    const manager = createFakeManager({
      start: async (spec) => {
        nextId += 1
        const taskId = `task-${nextId}`
        const failed = nextId === 2
        const descriptor =
          spec.atomicRunId === undefined
            ? undefined
            : {
                ...integratedDescriptor(`atomic-${String(nextId).padStart(32, "0")}`, spec.atomicRunId),
                phase: failed ? ("stopped" as const) : ("integrated" as const),
              }
        records.set(
          taskId,
          makeRecord({
            task_id: taskId,
            name: spec.name ?? taskId,
            status: failed ? "error" : "completed",
            error_message: failed ? "boom" : undefined,
            residency_state: "disposed",
            final_response: failed ? undefined : "done-1",
            ...(descriptor === undefined
              ? {}
              : {
                  workspace: { provider: "atomic" as const, descriptor, apply: true, promotion: "on_success" as const },
                }),
          }),
        )
        return { kind: "started", task_id: taskId, run_epoch: 1, name: spec.name ?? taskId, status: "running" }
      },
      get: (taskId) => records.get(taskId),
      waitFor: async (taskId) => {
        const record = records.get(taskId)
        if (record === undefined) throw new Error(`missing record ${taskId}`)
        return record
      },
      startAtomicRun: async (_sessionId, runId) => `omo-run-${runId}`,
      finishAtomicRun: async (run) => {
        finishedRuns.push(run)
        return "promoted" as const
      },
      discardAtomicRun: async (run) => {
        discardedRuns.push(run)
      },
    })

    const execute = buildTaskExecute(makeDeps(manager))

    // when
    const res = await execute(
      "tc-batch-2",
      {
        tasks: [
          { category: "quick", prompt: "write A", description: "write A" },
          { category: "quick", prompt: "write B", description: "write B" },
        ],
      },
      undefined,
      undefined,
      CTX,
    )

    // then
    expect(res.details.status).toBe("error")
    expect(finishedRuns).toHaveLength(0)
    expect(discardedRuns).toHaveLength(1)
    expect(discardedRuns[0]?.preserveRunView).toBe(true)
    expect(discardedRuns[0]?.workspaceIds).toEqual([`atomic-${"2".padStart(32, "0")}`])
    expect(res.details.atomic_promotion).toBe("review_required")
  })

  test("#given a background batch with two writing tasks #when started #then children share an omo-run-batch view and details report atomic_run_id without premature promotion", async () => {
    // given
    const finishedRuns: unknown[] = []
    const specs: Array<{ atomicRunId?: string }> = []
    let nextId = 0

    const manager = createFakeManager({
      start: async (spec) => {
        nextId += 1
        specs.push({ atomicRunId: spec.atomicRunId })
        return { kind: "started", task_id: `bg-${nextId}`, run_epoch: 1, name: `bg-${nextId}`, status: "running" }
      },
      startAtomicRun: async (_sessionId, runId) => `omo-run-${runId}`,
      finishAtomicRun: async (run) => {
        finishedRuns.push(run)
        return "promoted" as const
      },
    })

    const execute = buildTaskExecute(makeDeps(manager))

    // when
    const res = await execute(
      "tc-batch-3",
      {
        run_in_background: true,
        tasks: [
          { category: "quick", prompt: "write A", description: "write A" },
          { category: "quick", prompt: "write B", description: "write B" },
        ],
      },
      undefined,
      undefined,
      CTX,
    )

    // then
    expect(res.details.status).toBe("running")
    expect(res.details.atomic_run_id).toMatch(/^batch-/)
    expect(res.details.atomic_run_view).toBe(`omo-run-${res.details.atomic_run_id}`)
    expect(specs[0]?.atomicRunId).toBe(res.details.atomic_run_id)
    expect(specs[1]?.atomicRunId).toBe(res.details.atomic_run_id)
    expect(finishedRuns).toHaveLength(0)
  })

  test("#given a foreground batch where finishAtomicRunDetailed returns audit_blocked #when batch finishes #then details surface review_required, AUDIT_BLOCKED, and auditSummary", async () => {
    // given
    const records = new Map<string, TaskRecord>()
    let nextId = 0
    const auditSummary = {
      riskRating: "medium",
      totalFindings: 1,
      counts: { critical: 0, high: 0, medium: 1, low: 0, info: 0 },
      blocked: true,
      blockOn: "medium" as const,
      blockingFindings: [{ severity: "medium", summary: "Unvalidated boundary" }],
    }

    const manager = createFakeManager({
      start: async (spec) => {
        nextId += 1
        const taskId = `task-audit-${nextId}`
        const descriptor =
          spec.atomicRunId === undefined
            ? undefined
            : integratedDescriptor(`atomic-${String(nextId).padStart(32, "0")}`, spec.atomicRunId)
        records.set(
          taskId,
          makeRecord({
            task_id: taskId,
            name: spec.name ?? taskId,
            status: "completed",
            residency_state: "disposed",
            final_response: `done-${nextId}`,
            ...(descriptor === undefined
              ? {}
              : {
                  workspace: { provider: "atomic" as const, descriptor, apply: true, promotion: "on_success" as const },
                }),
          }),
        )
        return { kind: "started", task_id: taskId, run_epoch: 1, name: spec.name ?? taskId, status: "running" }
      },
      get: (taskId) => records.get(taskId),
      waitFor: async (taskId) => {
        const record = records.get(taskId)
        if (record === undefined) throw new Error(`missing record ${taskId}`)
        return record
      },
      startAtomicRun: async (_sessionId, runId) => `omo-run-${runId}`,
      finishAtomicRunDetailed: async () => ({
        status: "review_required",
        reason: "audit_blocked",
        auditSummary,
      }),
    })

    const execute = buildTaskExecute(makeDeps(manager))

    // when
    const res = await execute(
      "tc-batch-audit",
      {
        tasks: [
          { category: "quick", prompt: "write A", description: "write A" },
          { category: "quick", prompt: "write B", description: "write B" },
        ],
      },
      undefined,
      undefined,
      CTX,
    )

    // then
    expect(res.details.atomic_promotion).toBe("review_required")
    expect(res.details.atomic_triage_code).toBe("AUDIT_BLOCKED")
    expect(res.details.atomic_audit_summary).toEqual(auditSummary)
    const contentText = res.content[0]?.type === "text" ? res.content[0].text : ""
    expect(contentText).toContain("(review_required: audit_blocked)")
  })
})
