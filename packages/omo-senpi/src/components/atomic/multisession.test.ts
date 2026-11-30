import { describe, expect, onTestFinished, test } from "bun:test"
import { mkdirSync, mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createAtomicClient, type AtomicReadyProbe } from "@oh-my-opencode/atomic-core"
import { OmoAtomicSettingsSchema, type OmoAtomicSettings } from "@oh-my-opencode/omo-config-core"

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
    expect(warnings).toHaveLength(1)
  })
})
