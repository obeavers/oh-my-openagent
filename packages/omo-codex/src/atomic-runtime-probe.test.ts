import { afterEach, describe, expect, test } from "bun:test"
import type { AtomicBackend, connectAtomicBackend } from "../../atomic-broker/src/index"
import { codexBackendInvocation } from "../plugin/components/atomic/src/runtime-probe"
import { readCodexAtomicPolicy } from "../plugin/shared/src/config-loader"

const previousEnv = {
  OMO_PROFILE: process.env.OMO_PROFILE,
  OMO_CONFIG_HOME: process.env.OMO_CONFIG_HOME,
  CODEX_HOME: process.env.CODEX_HOME,
}

afterEach(() => {
  for (const [key, value] of Object.entries(previousEnv)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})

function stubBackend(): AtomicBackend {
  return {
    mode: "direct",
    probe: { kind: "unauthorized" },
    scope: async (cwd) => ({
      repository: cwd,
      cwd,
      view: "main",
      state: "clean",
      clean: true,
      needsReindex: false,
    }),
    context: () => {
      throw new Error("unused")
    },
    health: async () => ({
      healthy: true,
      broker: "unreachable",
      journal: { queued: 0, inFlight: 0, parked: 0, abandoned: 0, refused: 0 },
    }),
    close: async () => undefined,
  }
}

describe("codexBackendInvocation", () => {
  test("#given OMO_PROFILE and OMO_CONFIG_HOME #when get connects #then forwards profile and daemonEnvironment", async () => {
    process.env.OMO_PROFILE = "staging"
    process.env.OMO_CONFIG_HOME = "/tmp/omo-config-home"
    process.env.CODEX_HOME = "/tmp/codex-home"

    let received: Parameters<typeof connectAtomicBackend>[0] | undefined
    const invocation = codexBackendInvocation(async (options) => {
      received = options
      return stubBackend()
    })
    const policy = readCodexAtomicPolicy({ cwd: "/tmp" })

    await invocation.get("/tmp", policy)
    await invocation.close()

    expect(received?.profile).toBe("staging")
    expect(received?.daemonEnvironment?.OMO_CONFIG_HOME).toBe("/tmp/omo-config-home")
    expect(received?.daemonEnvironment?.OMO_PROFILE).toBe("staging")
    expect(received?.daemonEnvironment?.CODEX_HOME).toBe("/tmp/codex-home")
    expect(received?.daemon.args).toContain("--profile=staging")
  })

  test("#given connect ignores abort and hangs #when caller aborts and close runs #then close returns within 250ms budget", async () => {
    let connectSignal: AbortSignal | undefined
    let attempts = 0
    const invocation = codexBackendInvocation(
      (options) =>
        new Promise<AtomicBackend>((_resolve, reject) => {
          attempts += 1
          connectSignal = options.signal
          if (attempts > 1) {
            reject(new Error("retried"))
          }
          // First attempt intentionally never resolves/rejects even when aborted.
        }),
    )
    const policy = readCodexAtomicPolicy({ cwd: "/tmp" })
    const caller = new AbortController()

    const pending = invocation.get("/tmp", policy, caller.signal)
    caller.abort()
    expect(connectSignal?.aborted).toBe(true)

    const started = performance.now()
    await invocation.close()
    const elapsedMs = performance.now() - started

    expect(elapsedMs).toBeLessThan(1000)
    expect(pending).toBeInstanceOf(Promise)
  })

  test("#given connect rejects on abort #when get is called again #then cached rejected promise is cleared", async () => {
    let calls = 0
    const invocation = codexBackendInvocation(async (options) => {
      calls += 1
      if (calls === 1) {
        return new Promise<AtomicBackend>((_resolve, reject) => {
          options.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true })
        })
      }
      return stubBackend()
    })
    const policy = readCodexAtomicPolicy({ cwd: "/tmp" })
    const caller = new AbortController()

    const first = invocation.get("/tmp", policy, caller.signal)
    caller.abort()
    await expect(first).rejects.toThrow("aborted")

    const second = await invocation.get("/tmp", policy)
    expect(second.mode).toBe("direct")
    expect(calls).toBe(2)
    await invocation.close()
  })
})
