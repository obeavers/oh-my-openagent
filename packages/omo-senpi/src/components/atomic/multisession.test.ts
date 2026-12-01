import { describe, expect, onTestFinished, test } from "bun:test"
import { mkdirSync, mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createAtomicClient, type AtomicReadyProbe } from "@oh-my-opencode/atomic-core"
import { OmoAtomicSettingsSchema, type OmoAtomicSettings } from "@oh-my-opencode/omo-config-core"

import { atomicAllocationOwner, ownsAtomicTaskWorkspace } from "@oh-my-opencode/senpi-task"
import { workspaceFixture } from "../../../../atomic-core/src/workspace-test-fixture"
import { removeTree } from "../../../../../test-support/remove-tree"
import { FakeExtensionAPI } from "../../../test-support/fake-extension-api"
import type { ComponentContext } from "../../extension/types"
import { registerAtomicCompaction } from "./compaction"
import { registerAtomicWorkspaces } from "./workspaces"

const DEFAULT_ATOMIC = OmoAtomicSettingsSchema.parse({ enabled: true })
const TEST_CONTEXT_POLICY: OmoAtomicSettings["context"] = {
  ...DEFAULT_ATOMIC.context,
  enabled: true,
  budget_chars: 1500,
  timeout_ms: 1000,
  cache_ttl_ms: 30_000,
}

const TEST_ISOLATION_SETTINGS: OmoAtomicSettings["isolation"] = DEFAULT_ATOMIC.isolation

describe("Atomic multi-session isolation in Senpi", () => {
  test("#given per-session lifetime signals #when session A aborts #then session B compaction still runs", async () => {
    // given
    const pi = new FakeExtensionAPI()
    const controllers = new Map<string, AbortController>()
    const signalFor = (id: string): AbortSignal => {
      let controller = controllers.get(id)
      if (controller === undefined) {
        controller = new AbortController()
        controllers.set(id, controller)
      }
      return controller.signal
    }
    const resolved: string[] = []
    const compactionClient = createAtomicClient({
      executable: "atomic",
      environment: {},
      version: { major: 0, minor: 22, patch: 1, text: "0.22.1" },
      spawn: async () => ({ kind: "exited", exitCode: 1, stdout: "", stderr: "unavailable" }),
    })
    registerAtomicCompaction(pi, {
      client: compactionClient,
      policy: TEST_CONTEXT_POLICY,
      lifetime: signalFor,
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      resolve: async (eventCtx) => {
        const ctx = eventCtx as { sessionManager: { getSessionId: () => string } }
        resolved.push(ctx.sessionManager.getSessionId())
        return {
          scope: {
            cwd: "/repo",
            repository: "/repo",
            view: "main",
            state: "a".repeat(53),
            clean: true,
            needsReindex: false,
          },
          operations: { assignedIntent: () => undefined },
        }
      },
    })
    const makeCtx = (id: string) => ({
      cwd: "/repo",
      agentDir: "/agent",
      sessionManager: { getSessionId: () => id, getEntries: () => [], getBranch: () => [] },
    })

    // when
    signalFor("sess-a")
    signalFor("sess-b")
    controllers.get("sess-a")?.abort()
    await pi.dispatch("session_compact", { accepted: true }, makeCtx("sess-a"))
    await pi.dispatch("session_compact", { accepted: true }, makeCtx("sess-b"))

    // then
    expect(resolved).toEqual(["sess-b"])
  })

  test("#given child correlation hook throws #when correlated child session starts #then the rejection is caught and warned", async () => {
    // given
    const root = mkdtempSync(join(tmpdir(), "atomic-correlate-err-"))
    onTestFinished(() => removeTree(root))
    const repo = join(root, "repo")
    const home = join(root, "home")
    mkdirSync(join(repo, ".atomic"), { recursive: true })
    mkdirSync(home, { recursive: true })
    const warnings: unknown[] = []
    const pi = new FakeExtensionAPI()
    pi.cwd = repo
    const ctx = {
      logger: { info: () => {}, warn: (...args: unknown[]) => warnings.push(args), error: () => {} },
      config: { getFlag: () => false },
    } as unknown as ComponentContext
    const client = createAtomicClient({
      executable: "atomic",
      environment: {},
      version: { major: 0, minor: 22, patch: 1, text: "0.22.1" },
      spawn: async () => {
        throw new Error("hook dispatch transport closed")
      },
    })
    const authorization = {
      status: "ready",
      client,
      repositoryRoot: repo,
      currentView: "main",
      identity: "present",
      hookInstalledAgents: [],
      capabilities: {
        mutations: true,
        query: true,
        context: true,
        recording: true,
      },
    } as unknown as AtomicReadyProbe
    const workspaces = await registerAtomicWorkspaces(pi, ctx, {
      cwd: repo,
      port: {
        record: async () => "queued" as const,
        flush: async () => ({
          started: true,
          pending: 0,
          blocked: false,
          ended: true,
          turnOpen: false,
          correlation: "complete",
          ackedVerbs: [],
        }),
        close: async () => {},
      },
      settings: TEST_ISOLATION_SETTINGS,
      timeoutMs: 1000,
      resolveOwner: () => "omo",
      service: {
        authorization,
        home,
        recorderHealthy: () => true,
        invalidateContext: () => {},
        warn: () => {},
      },
    })
    const childPi = new FakeExtensionAPI()
    childPi.cwd = repo
    workspaces.correlate("parent-sess")(childPi as unknown as Parameters<ReturnType<typeof workspaces.correlate>>[0])

    // when
    await childPi.dispatch(
      "session_start",
      { type: "session_start" },
      {
        cwd: repo,
        agentDir: home,
        sessionManager: { getSessionId: () => "child-sess", getEntries: () => [], getBranch: () => [] },
      },
    )

    // then
    expect(
      warnings.some((entry) => Array.isArray(entry) && entry[0] === "Atomic child session correlation failed"),
    ).toBe(true)
  })

  test("#given an owned run workspace #when remediate and explicit finish_run run via workspaceOperation #then remediate uses an owned session_id and finish_run promotes even under manual policy", async () => {
    // given
    const atomic = await workspaceFixture({
      isolation: OmoAtomicSettingsSchema.parse({ enabled: true, isolation: { promotion: "manual" } }).isolation,
    })
    onTestFinished(() => atomic.dispose())
    const leadId = "lead-session"
    const pi = new FakeExtensionAPI()
    pi.cwd = atomic.repository
    const ctx = {
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      config: { getFlag: () => false },
    } as unknown as ComponentContext
    const authorization = {
      status: "ready",
      client: atomic.client,
      repositoryRoot: atomic.repository,
      currentView: "dev",
      identity: "present",
      hookInstalledAgents: [],
      capabilities: { mutations: true, query: true, context: true, recording: true },
    } as unknown as AtomicReadyProbe
    const workspaces = await registerAtomicWorkspaces(pi, ctx, {
      cwd: atomic.repository,
      port: {
        record: async () => "queued" as const,
        flush: async () => ({
          started: true,
          pending: 0,
          blocked: false,
          ended: true,
          turnOpen: false,
          correlation: "complete",
          ackedVerbs: [],
        }),
        close: async () => {},
      },
      settings: OmoAtomicSettingsSchema.parse({ enabled: true, isolation: { promotion: "manual" } }).isolation,
      timeoutMs: 1000,
      resolveOwner: () => "omo",
      inspectRunChild: async () => ({ item: { phase: "remediation" } }),
      service: {
        authorization,
        home: atomic.home,
        isolation: OmoAtomicSettingsSchema.parse({ enabled: true, isolation: { promotion: "manual" } }).isolation,
        recorderHealthy: () => true,
        invalidateContext: () => {},
        warn: () => {},
      },
    })
    if (workspaces.workspaceOperation === undefined) throw new Error("expected workspaceOperation")
    const leadCtx = {
      cwd: atomic.repository,
      agentDir: atomic.home,
      sessionManager: { getSessionId: () => leadId, getEntries: () => [], getBranch: () => [] },
    }
    const runId = "run-remediate-explicit"
    await workspaces.service.createRun({
      cwd: atomic.repository,
      sessionId: leadId,
      runId,
      workItem: atomic.intent,
      expectedChildren: 1,
      promotion: "manual",
    })
    const original = await workspaces.service.prepare({
      cwd: atomic.repository,
      runId,
      sessionId: atomicAllocationOwner(leadId),
      recorderSessionId: leadId,
      executor: "pi",
      workItem: atomic.intent,
      leaseSeconds: 3600,
    })

    // when: lead opens a remediation workspace and inspects it
    const remediated = await workspaces.workspaceOperation(
      { operation: "remediate", workspace_id: original.descriptor.workspace_id, run_id: runId },
      leadCtx,
    )
    expect(remediated.isError).toBeUndefined()
    const remediatedDesc = (remediated.details as { descriptor: { workspace_id: string; session_id: string } })
      .descriptor
    const inspected = await workspaces.workspaceOperation(
      { operation: "inspect", workspace_id: remediatedDesc.workspace_id },
      leadCtx,
    )

    // then: remediation descriptor carries an owned session_id and is inspectable by the lead
    expect(ownsAtomicTaskWorkspace(leadId, remediatedDesc.session_id)).toBe(true)
    expect(ownsAtomicTaskWorkspace("foreign-lead", remediatedDesc.session_id)).toBe(false)
    expect(inspected.isError).toBeUndefined()

    // when: original workspace records a change, stops, integrates, and lead calls finish_run explicitly
    await atomic.writeChange(original.descriptor.workspace_id, leadId)
    await workspaces.service.stop(original.descriptor.workspace_id, async () => undefined)
    await workspaces.service.integrate(original.descriptor.workspace_id)
    const finished = await workspaces.workspaceOperation(
      { operation: "finish_run", run_id: runId, workspace_ids: [original.descriptor.workspace_id] },
      leadCtx,
    )

    // then: explicit finish_run promotes instead of stopping at manual status
    expect(finished.isError).toBeUndefined()
    expect((finished.details as { outcome: string }).outcome).toBe("promoted")
  })

  test("#given a shared-checkout child #when correlate starts the child #then sessionFork runs with 0-indexed parent turn before session-start", async () => {
    // given
    const root = mkdtempSync(join(tmpdir(), "atomic-correlate-fork-"))
    onTestFinished(() => removeTree(root))
    const repo = join(root, "repo")
    const home = join(root, "home")
    mkdirSync(join(repo, ".atomic"), { recursive: true })
    mkdirSync(home, { recursive: true })
    const calls: Array<{ step: string; cwd: string; args: readonly string[] }> = []
    const pi = new FakeExtensionAPI()
    pi.cwd = repo
    const ctx = {
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      config: { getFlag: () => false },
    } as unknown as ComponentContext
    const client = createAtomicClient({
      executable: "atomic",
      environment: {},
      version: { major: 0, minor: 22, patch: 1, text: "0.22.1" },
      spawn: async ({ cwd, args }) => {
        if (args[0] === "session" && args[1] === "show") {
          return {
            kind: "exited",
            exitCode: 0,
            stdout: JSON.stringify([
              {
                session_id: "parent-sess",
                json_path: join(repo, ".atomic", "sessions", "parent-sess.json"),
                view_name: "main",
                parent_view: null,
                first_provenance: null,
                latest_provenance: null,
                turn_count: 2,
                started_at: 1,
                ended_at: null,
                status: "active",
              },
              [],
            ]),
            stderr: "",
          }
        }
        if (args[0] === "session" && args[1] === "fork") {
          calls.push({ step: "session-fork", cwd, args })
          return {
            kind: "exited",
            exitCode: 0,
            stdout: [
              "Forked session parent-sess",
              "  Parent manifest: P1",
              "  Child session: child-sess",
              "  Child manifest: C1",
              "  Fork turn: 1",
            ].join("\n"),
            stderr: "",
          }
        }
        if (args[0] === "agent" && args[1] === "hooks") {
          calls.push({ step: `hook:${args[3]}`, cwd, args })
        }
        return { kind: "exited", exitCode: 0, stdout: "", stderr: "" }
      },
    })
    const authorization = {
      status: "ready",
      client,
      repositoryRoot: repo,
      currentView: "main",
      identity: "present",
      hookInstalledAgents: [],
      capabilities: { mutations: true, query: true, context: true, recording: true },
    } as unknown as AtomicReadyProbe
    const workspaces = await registerAtomicWorkspaces(pi, ctx, {
      cwd: repo,
      port: {
        record: async () => "queued" as const,
        flush: async () => ({
          started: true,
          pending: 0,
          blocked: false,
          ended: true,
          turnOpen: false,
          correlation: "complete",
          ackedVerbs: [],
        }),
        close: async () => {},
      },
      settings: TEST_ISOLATION_SETTINGS,
      timeoutMs: 1000,
      resolveOwner: () => "omo",
      service: {
        authorization,
        home,
        recorderHealthy: () => true,
        invalidateContext: () => {},
        warn: () => {},
      },
    })

    // when: parent session has 2 user turns, then correlated child starts
    await pi.dispatch(
      "session_start",
      { type: "session_start" },
      {
        cwd: repo,
        agentDir: home,
        sessionManager: {
          getSessionId: () => "parent-sess",
          getEntries: () => [],
          getBranch: () => [
            { type: "message", id: "u1", message: { role: "user" } },
            { type: "message", id: "u2", message: { role: "user" } },
          ],
        },
      },
    )
    const childPi = new FakeExtensionAPI()
    childPi.cwd = repo
    workspaces.correlate("parent-sess")(childPi as unknown as Parameters<ReturnType<typeof workspaces.correlate>>[0])
    await childPi.dispatch(
      "session_start",
      { type: "session_start" },
      {
        cwd: repo,
        agentDir: home,
        sessionManager: { getSessionId: () => "child-sess", getEntries: () => [], getBranch: () => [] },
      },
    )

    // then
    expect(calls.map((entry) => entry.step)).toEqual(["session-fork", "hook:session-start"])
    expect(calls[0]?.args).toEqual([
      "session",
      "fork",
      "--no-color",
      "--at-turn=1",
      "--child=child-sess",
      "--",
      "parent-sess",
    ])
  })

  test("#given an isolated workspace descriptor with recorder_session_id #when recorder runs child session #then sessionFork runs before session-start and degrades cleanly on failure", async () => {
    // given
    const root = mkdtempSync(join(tmpdir(), "atomic-recorder-fork-"))
    onTestFinished(() => removeTree(root))
    const repo = join(root, "repo")
    const sandbox = join(root, "sandbox")
    const home = join(root, "home")
    mkdirSync(join(repo, ".atomic"), { recursive: true })
    mkdirSync(sandbox, { recursive: true })
    mkdirSync(home, { recursive: true })
    const warnings: unknown[][] = []
    let failFork = false
    const order: string[] = []
    const pi = new FakeExtensionAPI()
    pi.cwd = repo
    const ctx = {
      logger: { info: () => {}, warn: (...args: unknown[]) => warnings.push(args), error: () => {} },
      config: { getFlag: () => false },
    } as unknown as ComponentContext
    const client = createAtomicClient({
      executable: "atomic",
      environment: {},
      version: { major: 0, minor: 22, patch: 1, text: "0.22.1" },
      spawn: async ({ args }) => {
        if (args[0] === "session" && args[1] === "show") {
          order.push("session-show")
          return {
            kind: "exited",
            exitCode: 0,
            stdout: JSON.stringify([{ session_id: "lead-sess", turn_count: 1 }, []]),
            stderr: "",
          }
        }
        if (args[0] === "session" && args[1] === "fork") {
          order.push("session-fork")
          if (failFork) {
            return { kind: "exited", exitCode: 1, stdout: "", stderr: "fork unavailable" }
          }
          return {
            kind: "exited",
            exitCode: 0,
            stdout: [
              "Forked session lead-sess",
              "  Parent manifest: P1",
              "  Child session: sandbox-child-1",
              "  Child manifest: C1",
              "  Fork turn: 0",
            ].join("\n"),
            stderr: "",
          }
        }
        return { kind: "exited", exitCode: 0, stdout: "", stderr: "" }
      },
    })
    const authorization = {
      status: "ready",
      client,
      repositoryRoot: repo,
      currentView: "main",
      identity: "present",
      hookInstalledAgents: [],
      capabilities: { mutations: true, query: true, context: true, recording: true },
    } as unknown as AtomicReadyProbe
    const workspaces = await registerAtomicWorkspaces(pi, ctx, {
      cwd: repo,
      port: {
        record: async (session, event) => {
          order.push(`record:${session.sessionId}:${event.verb}`)
          return "queued" as const
        },
        flush: async () => ({
          started: true,
          pending: 0,
          blocked: false,
          ended: true,
          turnOpen: false,
          correlation: "complete",
          ackedVerbs: ["session-start"],
        }),
        close: async () => {},
      },
      settings: TEST_ISOLATION_SETTINGS,
      timeoutMs: 1000,
      resolveOwner: () => "omo",
      service: {
        authorization,
        home,
        recorderHealthy: () => true,
        invalidateContext: () => {},
        warn: () => {},
      },
    })
    const descriptor = {
      schema_version: 1 as const,
      provider: "atomic" as const,
      workspace_id: `atomic-${"c".repeat(32)}`,
      repository_root: repo,
      source_view: "main",
      view: `atomic-${"c".repeat(32)}`,
      target_view: "main",
      base_dir: sandbox,
      sandbox_dir: sandbox,
      relative_cwd: ".",
      owner: { host: { pid: process.pid } },
      session_id: atomicAllocationOwner("lead-sess"),
      recorder_session_id: "lead-sess",
      executor: "pi" as const,
      work_item: "work",
      lease_seconds: 60,
      lifecycle_ended: false,
      base_state: "A".repeat(52),
      phase: "running" as const,
      operation_id: "00000000-0000-4000-8000-000000000009",
    }

    // when: child 1 succeeds fork, child 2 encounters fork error
    const childOne = new FakeExtensionAPI()
    childOne.cwd = sandbox
    workspaces.recorder(descriptor)(childOne as unknown as Parameters<ReturnType<typeof workspaces.recorder>>[0])
    await childOne.dispatch(
      "session_start",
      { type: "session_start" },
      {
        cwd: sandbox,
        agentDir: home,
        sessionManager: { getSessionId: () => "sandbox-child-1", getEntries: () => [], getBranch: () => [] },
      },
    )

    failFork = true
    const childTwo = new FakeExtensionAPI()
    childTwo.cwd = sandbox
    workspaces.recorder(descriptor)(childTwo as unknown as Parameters<ReturnType<typeof workspaces.recorder>>[0])
    await childTwo.dispatch(
      "session_start",
      { type: "session_start" },
      {
        cwd: sandbox,
        agentDir: home,
        sessionManager: { getSessionId: () => "sandbox-child-2", getEntries: () => [], getBranch: () => [] },
      },
    )

    // then: both children record session-start strictly after fork attempt, and failure warns without blocking
    expect(order).toEqual([
      "session-show",
      "session-fork",
      "record:sandbox-child-1:session-start",
      "session-show",
      "session-fork",
      "record:sandbox-child-2:session-start",
    ])
    expect(warnings.some((entry) => entry[0] === "Atomic child session fork skipped")).toBe(true)
  })
})
