import { describe, expect, onTestFinished, test } from "bun:test"
import { mkdirSync, mkdtempSync, realpathSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Value } from "@sinclair/typebox/value"
import {
  ATOMIC_INTENT_REF_EDGES,
  AtomicError,
  createAtomicClient,
  type AtomicReadyProbe,
} from "@oh-my-opencode/atomic-core"
import { OmoAtomicSettingsSchema } from "@oh-my-opencode/omo-config-core"
import { atomicAllocationOwner } from "@oh-my-opencode/senpi-task"
import { readFixture } from "../../../../atomic-core/src/__fixtures__/replay-spawn"
import { workspaceFixture } from "../../../../atomic-core/src/workspace-test-fixture"
import { removeTree } from "../../../../../test-support/remove-tree"
import { FakeExtensionAPI } from "../../../test-support/fake-extension-api"
import type { ComponentContext } from "../../extension/types"
import { registerAtomicTools } from "./tools"
import { registerAtomicWorkspaces } from "./workspaces"

type RegisteredTool = {
  readonly name: string
  readonly parameters: unknown
  readonly execute: (
    id: string,
    input: unknown,
    signal: AbortSignal | undefined,
    update: unknown,
    eventCtx: unknown,
  ) => Promise<{
    readonly content: ReadonlyArray<{ readonly type: "text"; readonly text: string }>
    readonly details: unknown
    readonly isError?: boolean
  }>
}

function getRegisteredTool(pi: FakeExtensionAPI, name: string): RegisteredTool {
  const tool = pi.tools.find((entry) => entry["name"] === name)
  if (tool === undefined) throw new Error(`Tool ${name} not registered`)
  return tool as unknown as RegisteredTool
}

describe("registerAtomicTools error preservation, schema, and slow status hint", () => {
  test("#given AtomicError with message and diagnostic #when atomic_* tool fails #then bounded message and diagnostic are preserved for all error codes", async () => {
    // given
    const pi = new FakeExtensionAPI()
    const longDiagnostic = `stderr: ${"d".repeat(600)}`
    let nextError: AtomicError = new AtomicError("invalid_input", {
      operation: "intent author",
      sideEffectsPossible: false,
      message: "Field refs[0].edge must be one of the 5 supported Atomic edge names.",
    })
    registerAtomicTools(pi, {
      resolve: async () => ({
        scope: { cwd: "/repo", repository: "/repo", view: "main", state: "clean", clean: true, needsReindex: false },
        ownedSandbox: false,
        operations: {
          assignedIntent: () => undefined,
          execute: async () => {
            throw nextError
          },
        } as unknown as Parameters<typeof registerAtomicTools>[1]["resolve"] extends (
          ...args: never[]
        ) => Promise<{ readonly operations: infer O }>
          ? O
          : never,
      }),
      saveAssignment: () => {},
    })
    const intentTool = getRegisteredTool(pi, "atomic_intent")

    // when: invalid_input fails with an actionable message
    const invalidRes = await intentTool.execute("t1", { operation: "author" }, undefined, undefined, {})

    // then: message is preserved in details and JSON text
    expect(invalidRes.isError).toBe(true)
    const invalidDetails = invalidRes.details as Record<string, unknown>
    expect(invalidDetails["code"]).toBe("invalid_input")
    expect(invalidDetails["message"]).toBe("Field refs[0].edge must be one of the 5 supported Atomic edge names.")
    expect(invalidDetails["diagnostic"]).toBeUndefined()
    expect(JSON.parse(invalidRes.content[0]?.text ?? "{}")).toEqual(invalidDetails)

    // when: command_failed includes a long diagnostic
    nextError = new AtomicError("command_failed", {
      operation: "intent start",
      sideEffectsPossible: true,
      message: "atomic intent start refused",
      diagnostic: longDiagnostic,
    })
    const cmdRes = await intentTool.execute("t2", { operation: "start" }, undefined, undefined, {})

    // then: both message and bounded diagnostic (<= 500 chars) are preserved
    expect(cmdRes.isError).toBe(true)
    const cmdDetails = cmdRes.details as Record<string, unknown>
    expect(cmdDetails["code"]).toBe("command_failed")
    expect(cmdDetails["message"]).toBe("atomic intent start refused")
    expect(typeof cmdDetails["diagnostic"]).toBe("string")
    expect((cmdDetails["diagnostic"] as string).length).toBeLessThanOrEqual(500)
    expect((cmdDetails["diagnostic"] as string).endsWith("...[truncated]")).toBe(true)
  })

  test("#given atomic_intent parameter schema #when validating operations, goal, and ref edges #then delete, link, goal, and the 5 Atomic edges are accepted while unknown edges fail", () => {
    // given
    const pi = new FakeExtensionAPI()
    registerAtomicTools(pi, {
      resolve: async () => {
        throw new Error("unused")
      },
      saveAssignment: () => {},
    })
    const intentTool = getRegisteredTool(pi, "atomic_intent")
    const schema = intentTool.parameters as Parameters<typeof Value.Check>[0]

    // when / then: delete and link operations and goal parameter validate
    expect(Value.Check(schema, { operation: "delete", intent_id: "urn:atomic:intent:1" })).toBe(true)
    expect(
      Value.Check(schema, {
        operation: "link",
        intent_id: "urn:atomic:intent:1",
        goal: "Ship hardening",
        refs: ATOMIC_INTENT_REF_EDGES.map((edge) => ({ to: "urn:atomic:intent:2", edge })),
      }),
    ).toBe(true)

    // when / then: unknown edge value is rejected by the schema
    expect(
      Value.Check(schema, {
        operation: "author",
        title: "Test",
        refs: [{ to: "urn:atomic:intent:2", edge: "invalidEdge" }],
      }),
    ).toBe(false)
  })

  test("#given a slow atomic_vcs status call #when status exceeds the threshold #then an .atomicignore hint is attached once per runtime instance", async () => {
    // given
    const pi = new FakeExtensionAPI()
    registerAtomicTools(pi, {
      slowStatusThresholdMs: 10,
      resolve: async () => ({
        scope: { cwd: "/repo", repository: "/repo", view: "main", state: "clean", clean: true, needsReindex: false },
        ownedSandbox: false,
        operations: {
          assignedIntent: () => undefined,
          execute: async () => {
            await Bun.sleep(20)
            return { view: "main", clean: true }
          },
        } as unknown as Parameters<typeof registerAtomicTools>[1]["resolve"] extends (
          ...args: never[]
        ) => Promise<{ readonly operations: infer O }>
          ? O
          : never,
      }),
      saveAssignment: () => {},
    })
    const vcsTool = getRegisteredTool(pi, "atomic_vcs")

    // when: status runs slowly twice
    const first = await vcsTool.execute("s1", { operation: "status" }, undefined, undefined, {})
    const second = await vcsTool.execute("s2", { operation: "status" }, undefined, undefined, {})

    // then: hint appears on the first slow call only
    const firstDetails = first.details as Record<string, unknown>
    const secondDetails = second.details as Record<string, unknown>
    expect(firstDetails["view"]).toBe("main")
    expect(typeof firstDetails["hint"]).toBe("string")
    expect(String(firstDetails["hint"])).toContain(".atomicignore")
    expect(secondDetails["hint"]).toBeUndefined()
  })

  test("#given atomic_workspace operation errors #when workspaceOperation fails with AtomicError #then message and diagnostic are preserved", async () => {
    // given
    const root = mkdtempSync(join(tmpdir(), "atomic-ws-err-"))
    onTestFinished(() => removeTree(root))
    const repo = join(root, "repo")
    const home = join(root, "home")
    mkdirSync(join(repo, ".atomic"), { recursive: true })
    mkdirSync(home, { recursive: true })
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
      spawn: async () => ({ kind: "exited", exitCode: 0, stdout: "", stderr: "" }),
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
      settings: OmoAtomicSettingsSchema.parse({
        enabled: true,
        isolation: { sandbox_root: join(root, "sandboxes") },
      }).isolation,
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
    const sessionCtx = {
      cwd: repo,
      agentDir: home,
      sessionManager: { getSessionId: () => "lead-1", getEntries: () => [], getBranch: () => [] },
    }

    // when: finish_run is called without workspace_ids
    const failed = await workspaces.workspaceOperation?.({ operation: "finish_run", run_id: "run-1" }, sessionCtx)

    // then: error details preserve both code and message
    expect(failed?.isError).toBe(true)
    const details = failed?.details as Record<string, unknown>
    expect(details["code"]).toBe("invalid_input")
    expect(details["message"]).toBe("finish_run requires run_id and at least one workspace_id belonging to the run.")
  })

  test("#given resolveSource #when no started intent is assigned #then actionable error is thrown and viewList is used when intent is present", async () => {
    // given
    const root = realpathSync(mkdtempSync(join(tmpdir(), "atomic-resolve-src-")))
    onTestFinished(() => removeTree(root))
    const repo = join(root, "repo")
    const home = join(root, "home")
    mkdirSync(join(repo, ".atomic"), { recursive: true })
    mkdirSync(home, { recursive: true })
    const commands: string[] = []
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
      spawn: async ({ args }) => {
        commands.push(`${args[0]} ${args[1] ?? ""}`.trim())
        if (args[0] === "view" && args[1] === "list") {
          return {
            kind: "exited",
            exitCode: 0,
            stdout: JSON.stringify({
              schema_version: 1,
              repository_root: repo,
              source: "local",
              remote: "",
              current_view: "main",
              views: [
                {
                  name: "main",
                  scope: "main",
                  parent: null,
                  current: true,
                  change_count: 0,
                  own_change_count: 0,
                  inherited_change_count: 0,
                  state: "S1",
                  set_id: "SET1",
                },
              ],
            }),
            stderr: "",
          }
        }
        if (args[0] === "intent" && args[1] === "list") {
          return {
            kind: "exited",
            exitCode: 0,
            stdout: JSON.stringify([
              {
                id: "urn:atomic:intent:started",
                status: "in_progress",
                title: "Work",
                attested: "yes",
                kind: "feature",
                verifies: "none",
              },
            ]),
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
      settings: OmoAtomicSettingsSchema.parse({
        enabled: true,
        isolation: { sandbox_root: join(root, "sandboxes") },
      }).isolation,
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

    // when / then: missing intent throws actionable error
    await expect(workspaces.resolveSource(repo, "missing-session")).rejects.toThrow(
      "No started Atomic intent found. Run atomic_intent author and atomic_intent start before launching an isolated subagent, or pass isolated: false explicitly.",
    )

    // when: session has started intent and resolveSource runs
    await pi.dispatch(
      "session_start",
      { type: "session_start" },
      {
        cwd: repo,
        agentDir: home,
        sessionManager: {
          getSessionId: () => "lead-started",
          getEntries: () => [{ type: "custom", customType: "omo-atomic:intent", data: "urn:atomic:intent:started" }],
          getBranch: () => [],
        },
      },
    )
    const resolved = await workspaces.resolveSource(repo, "lead-started")

    // then: view list was used instead of status
    expect(resolved.intent).toBe("urn:atomic:intent:started")
    expect(commands).toContain("view list")
    expect(commands).not.toContain("status")
  })

  test("#given atomic_vcs review and atomic_intent publish_review schemas #when validating v0.23 parameters #then valid inputs pass and unknown operations fail", () => {
    // given
    const pi = new FakeExtensionAPI()
    registerAtomicTools(pi, {
      resolve: async () => {
        throw new Error("unused")
      },
      saveAssignment: () => {},
    })
    const vcsSchema = getRegisteredTool(pi, "atomic_vcs").parameters as Parameters<typeof Value.Check>[0]
    const intentSchema = getRegisteredTool(pi, "atomic_intent").parameters as Parameters<typeof Value.Check>[0]

    // when / then
    expect(
      Value.Check(vcsSchema, {
        operation: "review",
        from: "feature",
        to: "dev",
        risk_profile: "strict",
        details: true,
        html: false,
      }),
    ).toBe(true)
    expect(
      Value.Check(intentSchema, {
        operation: "publish_review",
        intent_id: "urn:atomic:intent:1",
        change: "ABC123",
        findings: "/tmp/findings.json",
        dry_run: true,
      }),
    ).toBe(true)
    expect(Value.Check(vcsSchema, { operation: "unknown_op" })).toBe(false)
  })

  test("#given atomic_vcs status returning slow_status_hint #when status exceeds threshold #then duplicate hint is not attached and fallback stays suppressed", async () => {
    // given
    const pi = new FakeExtensionAPI()
    let call = 0
    registerAtomicTools(pi, {
      slowStatusThresholdMs: 10,
      resolve: async () => ({
        scope: { cwd: "/repo", repository: "/repo", view: "main", state: "clean", clean: true, needsReindex: false },
        ownedSandbox: false,
        operations: {
          assignedIntent: () => undefined,
          execute: async () => {
            call += 1
            await Bun.sleep(20)
            return call === 1
              ? { view: "main", clean: true, slow_status_hint: "Add build artifacts to .atomicignore." }
              : { view: "main", clean: true }
          },
        } as unknown as Parameters<typeof registerAtomicTools>[1]["resolve"] extends (
          ...args: never[]
        ) => Promise<{ readonly operations: infer O }>
          ? O
          : never,
      }),
      saveAssignment: () => {},
    })
    const vcsTool = getRegisteredTool(pi, "atomic_vcs")

    // when
    const first = await vcsTool.execute("s1", { operation: "status" }, undefined, undefined, {})
    const second = await vcsTool.execute("s2", { operation: "status" }, undefined, undefined, {})

    // then
    const firstDetails = first.details as Record<string, unknown>
    const secondDetails = second.details as Record<string, unknown>
    expect(firstDetails["slow_status_hint"]).toBe("Add build artifacts to .atomicignore.")
    expect(firstDetails["hint"]).toBeUndefined()
    expect(secondDetails["hint"]).toBeUndefined()
  })

  test("#given mutationRefusal is set #when calling atomic_workspace #then read-only list and inspect bypass refusal while promote is blocked", async () => {
    // given
    const pi = new FakeExtensionAPI()
    const calls: string[] = []
    registerAtomicTools(pi, {
      mutationRefusal: "identity_missing",
      resolve: async () => {
        throw new Error("unused")
      },
      saveAssignment: () => {},
      workspaceOperation: (async (input: unknown) => {
        const op = String((input as { operation?: string }).operation)
        calls.push(op)
        const details = { workspaces: [] }
        return { content: [{ type: "text" as const, text: JSON.stringify(details) }], details }
      }) as Parameters<typeof registerAtomicTools>[1]["workspaceOperation"],
    })
    const wsTool = getRegisteredTool(pi, "atomic_workspace")

    // when
    const listed = await wsTool.execute("w1", { operation: "list" }, undefined, undefined, {})
    const inspected = await wsTool.execute(
      "w2",
      { operation: "inspect", workspace_id: "atomic-0123456789abcdef0123456789abcdef" },
      undefined,
      undefined,
      {},
    )
    const promoted = await wsTool.execute(
      "w3",
      { operation: "promote", workspace_id: "atomic-0123456789abcdef0123456789abcdef" },
      undefined,
      undefined,
      {},
    )

    // then
    expect(listed.isError).toBeUndefined()
    expect(inspected.isError).toBeUndefined()
    expect(promoted.isError).toBe(true)
    expect(calls).toEqual(["list", "inspect"])
  })

  test("#given owned and foreign workspaces #when atomic_workspace list and finish_run run #then list filters by owner and run_id and finish_run surfaces audit_blocked summary", async () => {
    // given
    const baseIsolation = OmoAtomicSettingsSchema.parse({ enabled: true }).isolation
    const atomic = await workspaceFixture({
      version: { major: 0, minor: 23, patch: 0, text: "0.23.0" },
      isolation: {
        ...baseIsolation,
        promotion: "manual",
        audit: { enabled: true, block_on: "medium" },
      },
    })
    onTestFinished(() => atomic.dispose())
    atomic.faults.reviewReport = JSON.parse(readFixture("review-from-to-json.txt", "0.23"))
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
      settings: {
        ...baseIsolation,
        promotion: "manual",
        audit: { enabled: true, block_on: "medium" },
      },
      timeoutMs: 2000,
      resolveOwner: () => "omo",
      service: {
        authorization,
        home: atomic.home,
        isolation: {
          ...baseIsolation,
          promotion: "manual",
          audit: { enabled: true, block_on: "medium" },
        },
        recorderHealthy: () => true,
        invalidateContext: () => {},
        warn: () => {},
      },
    })
    const leadId = "lead-list-1"
    const sessionCtx = {
      cwd: atomic.repository,
      agentDir: atomic.home,
      sessionManager: { getSessionId: () => leadId, getEntries: () => [], getBranch: () => [] },
    }
    await workspaces.service.createRun({
      cwd: atomic.repository,
      runId: "run-audit",
      sessionId: leadId,
      workItem: atomic.intent,
      promotion: "manual",
    })
    const childA = await workspaces.service.prepare({
      cwd: atomic.repository,
      sessionId: atomicAllocationOwner(leadId),
      recorderSessionId: leadId,
      runId: "run-audit",
      executor: "pi",
      workItem: atomic.intent,
      leaseSeconds: 60,
    })
    const childB = await workspaces.service.prepare({
      cwd: atomic.repository,
      sessionId: atomicAllocationOwner("other-lead"),
      recorderSessionId: "other-lead",
      executor: "pi",
      workItem: atomic.intent,
      leaseSeconds: 60,
    })
    await atomic.writeChange(childA.descriptor.workspace_id)
    await workspaces.service.stop(childA.descriptor.workspace_id, async () => undefined)
    await workspaces.service.integrate(childA.descriptor.workspace_id)

    // when: list all owned workspaces and filtered by run_id
    const listedAll = await workspaces.workspaceOperation?.({ operation: "list" }, sessionCtx)
    const listedOtherRun = await workspaces.workspaceOperation?.({ operation: "list", run_id: "run-none" }, sessionCtx)
    // when: finish_run hits audit_blocked on 0.23
    const finished = await workspaces.workspaceOperation?.(
      { operation: "finish_run", run_id: "run-audit", workspace_ids: [childA.descriptor.workspace_id] },
      sessionCtx,
    )

    // then
    expect(listedAll?.isError).toBeUndefined()
    const allItems = (listedAll?.details as { workspaces: Array<{ workspace_id: string }> }).workspaces
    expect(allItems.map((item) => item.workspace_id)).toEqual([childA.descriptor.workspace_id])
    expect(allItems.some((item) => item.workspace_id === childB.descriptor.workspace_id)).toBe(false)
    expect((listedOtherRun?.details as { workspaces: unknown[] }).workspaces).toEqual([])

    expect(finished?.isError).toBeUndefined()
    expect(finished?.details).toMatchObject({
      run_id: "run-audit",
      outcome: "review_required",
      reason: "audit_blocked",
      auditSummary: {
        blocked: true,
        blockOn: "medium",
        totalFindings: 1,
      },
    })
  })

  test("#given resolveSource with intent_policy auto_kickoff #when no intent is assigned #then kickoffIntent is called and the returned intent is resolved", async () => {
    // given
    const root = realpathSync(mkdtempSync(join(tmpdir(), "atomic-auto-kickoff-")))
    onTestFinished(() => removeTree(root))
    const repo = join(root, "repo")
    const home = join(root, "home")
    mkdirSync(join(repo, ".atomic"), { recursive: true })
    mkdirSync(home, { recursive: true })
    const kickoffs: Array<{ readonly sessionId: string; readonly title: string }> = []
    const activeIntents: Array<{
      readonly id: string
      readonly status: string
      readonly title: string
      readonly attested: string
      readonly kind: string
      readonly verifies: string
    }> = []
    const pi = new FakeExtensionAPI()
    pi.cwd = repo
    const ctx = {
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      config: { getFlag: () => false },
    } as unknown as ComponentContext
    const client = createAtomicClient({
      executable: "atomic",
      environment: {},
      version: { major: 0, minor: 23, patch: 0, text: "0.23.0" },
      spawn: async ({ args }) => {
        if (args[0] === "view" && args[1] === "list") {
          return {
            kind: "exited",
            exitCode: 0,
            stdout: JSON.stringify({
              schema_version: 1,
              repository_root: repo,
              source: "local",
              remote: "",
              current_view: "main",
              views: [
                {
                  name: "main",
                  scope: "main",
                  parent: null,
                  current: true,
                  change_count: 0,
                  own_change_count: 0,
                  inherited_change_count: 0,
                  state: "S1",
                  set_id: "SET1",
                },
              ],
            }),
            stderr: "",
          }
        }
        if (args[0] === "intent" && args[1] === "list") {
          return { kind: "exited", exitCode: 0, stdout: JSON.stringify(activeIntents), stderr: "" }
        }
        return { kind: "exited", exitCode: 0, stdout: "[]", stderr: "" }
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
      settings: OmoAtomicSettingsSchema.parse({
        enabled: true,
        isolation: { sandbox_root: join(root, "sandboxes"), intent_policy: "auto_kickoff" },
      }).isolation,
      kickoffIntent: async (sessionId, title) => {
        kickoffs.push({ sessionId, title })
        activeIntents.push({
          id: "urn:atomic:intent:auto-1",
          status: "in_progress",
          title,
          attested: "yes",
          kind: "feature",
          verifies: "none",
        })
        return "urn:atomic:intent:auto-1"
      },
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

    // when
    const resolved = await workspaces.resolveSource(repo, "lead-auto")

    // then
    expect(kickoffs).toEqual([{ sessionId: "lead-auto", title: "Isolated subagent work" }])
    expect(resolved.intent).toBe("urn:atomic:intent:auto-1")
  })
})
