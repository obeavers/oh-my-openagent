import { afterEach, describe, expect, test } from "bun:test"
import { mkdtemp } from "node:fs/promises"
import { realpathSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { buildIdentityPaths, GitMemoryRepo } from "@oh-my-opencode/memory-core"

import { IdleInjectionCoordinator } from "../../extension/idle-injection-coordinator"
import type { ComponentContext } from "../../extension/types"
import { createMemoryBinding } from "./binding"
import { createMemoryIdentityContext } from "./context"
import { MemoryFakeExtensionAPI, componentContext, loadedMemoryConfig, memorySettings } from "./memory.test-support"
import { rmEfaultTolerant } from "./teardown.test-support"
import { createMemoryWiring } from "./wiring"

const roots: string[] = []
afterEach(async () => {
  for (const root of roots.splice(0)) await rmEfaultTolerant(root)
})

type AtomicContext = Pick<ComponentContext, "atomicDisplacement" | "atomicProjectRecall">

async function register(atomic: AtomicContext) {
  const root = realpathSync.native(await mkdtemp(join(tmpdir(), "omo-memory-scope-")))
  roots.push(root)
  const identity = "scope-agent"
  const paths = buildIdentityPaths(join(root, "memory"), identity)
  await new GitMemoryRepo({ dir: paths.repo, agentId: identity }).init({
    seedFiles: [{ relativePath: "system/persona.md", content: "---\ndescription: Persona\n---\npersona\n" }],
  })
  const context = createMemoryIdentityContext({
    identity,
    identityPaths: paths,
    binding: createMemoryBinding({ identity, repoPath: paths.repo, boundAt: 1 }),
  })
  const memory = memorySettings()
  const pi = new MemoryFakeExtensionAPI()
  const wiring = createMemoryWiring({
    sessions: new Map([["scope-session", { context }]]),
    loadConfig: () => ({ ...loadedMemoryConfig(memory), config: { memory, categories: {} } }),
    cwd: () => root,
    env: {},
  })
  const ctx = { ...componentContext(), ...atomic, idleCoordinator: new IdleInjectionCoordinator(() => {}) }
  wiring.registerStatic(pi, ctx)
  const events = pi.handlers.map((registration) => registration.event)
  return {
    ctx,
    tools: pi.tools.map((tool) => tool["name"]).sort(),
    toolResultHandlers: events.filter((event) => event === "tool_result").length,
    beforeAgentStartHandlers: events.filter((event) => event === "before_agent_start").length,
  }
}

describe("memory_scope displacement at the memory wiring", () => {
  test("#given no Atomic runtime #when memory registers #then the legacy surface is complete", async () => {
    const baseline = await register({})

    expect(baseline.tools).toContain("memory")
    expect(baseline.ctx.atomicProjectMemory).toBeDefined()
    expect(baseline.toolResultHandlers).toBeGreaterThan(0)
  })

  test("#given project_only scope #when memory registers #then personal memory stays and only project-store recall yields to the vault", async () => {
    const baseline = await register({})
    const scoped = await register({
      atomicProjectRecall: true,
      atomicDisplacement: { memory_recall: false, memory_tool: false, git_master: false },
    })

    expect(scoped.tools).toEqual(baseline.tools)
    expect(scoped.beforeAgentStartHandlers).toBe(baseline.beforeAgentStartHandlers)
    expect(scoped.toolResultHandlers).toBe(baseline.toolResultHandlers - 1)
    expect(scoped.ctx.atomicProjectMemory).toBeDefined()
  })

  test("#given memory_scope all #when memory registers #then the legacy memory tool and recall are displaced", async () => {
    const baseline = await register({})
    const displaced = await register({
      atomicDisplacement: { memory_recall: true, memory_tool: true, git_master: false },
    })

    expect(displaced.tools).not.toContain("memory")
    expect(displaced.beforeAgentStartHandlers).toBeLessThan(baseline.beforeAgentStartHandlers)
  })
})
