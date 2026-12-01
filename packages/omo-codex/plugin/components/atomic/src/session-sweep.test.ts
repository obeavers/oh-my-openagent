import { afterEach, describe, expect, test } from "bun:test"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  createAtomicClient,
  type AtomicReadyProbe,
  type AtomicWorkspaceService,
} from "../../../../../atomic-core/src/index"
import { OmoAtomicSettingsSchema } from "../../../../../omo-config-core/src/index"
import { codexHookErrorLogPath } from "./hook-error-log"
import { runBoundedSessionSweep } from "./session-sweep"

const dirs: string[] = []

afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

function makeProbe(repositoryRoot: string): AtomicReadyProbe {
  const version = { major: 0, minor: 22, patch: 1, text: "0.22.1" }
  const client = createAtomicClient({
    executable: "atomic",
    version,
    environment: {},
    spawn: async () => ({ kind: "exited", exitCode: 0, stdout: "", stderr: "" }),
  })
  return {
    kind: "ready",
    client,
    executable: "atomic",
    version,
    compatibility: client.compatibility,
    repositoryRoot,
    currentView: "dev",
    identity: "present",
    capabilities: { mutations: true, recording: true },
    hookInstalledAgents: [],
  }
}

describe("Codex Atomic SessionStart sweep", () => {
  test("#given an enabled policy #when sweep runs twice within throttle window #then first sweeps and second is throttled", async () => {
    // given
    const root = await mkdtemp(join(tmpdir(), "omo-codex-sweep-"))
    dirs.push(root)
    const policy = { authorized: true, settings: OmoAtomicSettingsSchema.parse({ enabled: true }), diagnostics: [] }
    let sweeps = 0
    let disposed = 0
    const createService = async () =>
      ({
        sweep: async () => {
          sweeps++
          return []
        },
        dispose: () => {
          disposed++
        },
      }) as unknown as AtomicWorkspaceService

    // when
    const first = await runBoundedSessionSweep({
      probe: makeProbe(root),
      policy,
      home: root,
      stateRoot: root,
      now: () => 1_000,
      throttleMs: 60_000,
      createService,
    })
    const second = await runBoundedSessionSweep({
      probe: makeProbe(root),
      policy,
      home: root,
      stateRoot: root,
      now: () => 2_000,
      throttleMs: 60_000,
      createService,
    })

    // then
    expect(first).toBe("swept")
    expect(second).toBe("throttled")
    expect(sweeps).toBe(1)
    expect(disposed).toBe(1)
  })

  test("#given a hung or failing sweep #when SessionStart runs #then it bounds time, disposes, logs errors, and never throws", async () => {
    // given
    const root = await mkdtemp(join(tmpdir(), "omo-codex-sweep-bound-"))
    dirs.push(root)
    const policy = { authorized: true, settings: OmoAtomicSettingsSchema.parse({ enabled: true }), diagnostics: [] }
    let disposed = 0

    // when: hung sweep hits budget
    const timedOut = await runBoundedSessionSweep({
      probe: makeProbe(join(root, "repo-hang")),
      policy,
      home: root,
      stateRoot: root,
      budgetMs: 25,
      createService: async () =>
        ({
          sweep: () => new Promise<never>(() => undefined),
          dispose: () => {
            disposed++
          },
        }) as unknown as AtomicWorkspaceService,
    })

    // when: failing sweep logs and returns "error"
    const failed = await runBoundedSessionSweep({
      probe: makeProbe(join(root, "repo-fail")),
      policy,
      home: root,
      stateRoot: root,
      createService: async () =>
        ({
          sweep: async () => {
            throw new Error("sweep lock busy")
          },
          dispose: () => {
            disposed++
          },
        }) as unknown as AtomicWorkspaceService,
    })

    // then
    expect(timedOut).toBe("timed_out")
    expect(failed).toBe("error")
    expect(disposed).toBe(2)
    const logged = await readFile(codexHookErrorLogPath(root), "utf8")
    expect(logged).toContain("session-start-sweep")
    expect(logged).toContain("sweep lock busy")
  })
})
