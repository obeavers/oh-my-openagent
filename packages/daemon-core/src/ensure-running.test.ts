import { describe, it, expect } from "bun:test"
import { join } from "node:path"
import { tmpdir } from "node:os"
import {
  daemonEndpointPaths,
  ensureDaemonRunning,
  type EnsureDaemonDeps,
  DaemonUnreachableError,
  resolveDaemonNodeExecutable,
} from "./index.ts"
const daemonTestPaths = (dir: string) => daemonEndpointPaths({ dir, basename: "daemon", pipePrefix: "omo-test" })
const PATHS = daemonTestPaths(join(tmpdir(), "ensure-test"))
interface Harness {
  deps: EnsureDaemonDeps
  counts: { spawn: number }
}

function makeHarness(config: { probeQueue: boolean[]; onSpawnPush?: boolean[] }): Harness {
  const queue = [...config.probeQueue]
  const counts = { spawn: 0 }
  let now = 0

  const deps: EnsureDaemonDeps = {
    probe: () => Promise.resolve(queue.shift() ?? false),
    spawnDaemon: () => {
      counts.spawn += 1
      for (const value of config.onSpawnPush ?? []) queue.push(value)
    },
    sleep: (ms) => {
      now += ms
      return Promise.resolve()
    },
    now: () => now,
  }

  return { deps, counts }
}

describe("ensureDaemonRunning", () => {
  it("probes without respawning for five seconds after failed readiness, then allows recovery", async () => {
    const paths = daemonTestPaths(join(tmpdir(), "lsp-cooldown-expiry"))
    const { deps, counts } = makeHarness({ probeQueue: [] })
    const options = { readyTimeoutMs: 300, pollIntervalMs: 100 }
    await expect(ensureDaemonRunning(paths, deps, options)).rejects.toBeInstanceOf(DaemonUnreachableError)
    await expect(ensureDaemonRunning({ ...paths }, { ...deps }, options)).rejects.toBeInstanceOf(DaemonUnreachableError)
    expect(counts.spawn).toBe(1)
    expect(deps.now()).toBe(300)

    await deps.sleep(4_999)
    await expect(ensureDaemonRunning(paths, deps, options)).rejects.toBeInstanceOf(DaemonUnreachableError)
    expect(counts.spawn).toBe(1)
    await deps.sleep(1)
    await expect(ensureDaemonRunning(paths, deps, options)).rejects.toBeInstanceOf(DaemonUnreachableError)
    expect(counts.spawn).toBe(2)
  })

  it("does not suppress another endpoint or a reachable daemon during cooldown", async () => {
    const paths = daemonTestPaths(join(tmpdir(), "lsp-cooldown-isolation"))
    const { deps, counts } = makeHarness({ probeQueue: [] })
    await expect(ensureDaemonRunning(paths, deps, { readyTimeoutMs: 0 })).rejects.toBeInstanceOf(DaemonUnreachableError)
    const other = daemonTestPaths(join(tmpdir(), "lsp-cooldown-other"))
    await ensureDaemonRunning(other, { ...deps, probe: async () => counts.spawn > 1 })
    expect(counts.spawn).toBe(2)
    await ensureDaemonRunning(paths, { ...deps, probe: async () => true })
    await ensureDaemonRunning(paths, { ...deps, probe: async () => counts.spawn > 2 })
    expect(counts.spawn).toBe(3)
  })

  it("#given the cached Node executable was removed #when resolving the daemon launcher #then uses argv0", () => {
    const executable = resolveDaemonNodeExecutable(
      "/opt/homebrew/Cellar/node/26.5.0/bin/node",
      "/opt/homebrew/bin/node",
      (path) => path === "/opt/homebrew/bin/node",
    )

    expect(executable).toBe("/opt/homebrew/bin/node")
  })

  it("#given no absolute Node launcher remains #when resolving the daemon launcher #then uses PATH", () => {
    const executable = resolveDaemonNodeExecutable("/removed/node", "node", () => false)

    expect(executable).toBe("node")
  })

  it("#given the cached Node executable still exists #when resolving the daemon launcher #then preserves it", () => {
    const executable = resolveDaemonNodeExecutable("/runtime/node", "node", (path) => path === "/runtime/node")

    expect(executable).toBe("/runtime/node")
  })

  it("#given daemon already reachable #when ensure #then does not lock or spawn", async () => {
    const { deps, counts } = makeHarness({ probeQueue: [true] })
    await ensureDaemonRunning(PATHS, deps)
    expect(counts.spawn).toBe(0)
  })

  it("#given not running #when ensure #then spawns without owning the daemon lock and waits", async () => {
    const { deps, counts } = makeHarness({
      probeQueue: [false, false],
      onSpawnPush: [true],
    })
    await ensureDaemonRunning(PATHS, deps)
    expect(counts.spawn).toBe(1)
  })

  it("#given another candidate wins after spawn #when ensure #then authenticated polling observes it", async () => {
    const { deps, counts } = makeHarness({
      probeQueue: [false, false, true],
    })
    await ensureDaemonRunning(PATHS, deps)
    expect(counts.spawn).toBe(1)
  })

  it("#given spawn never becomes reachable #when ensure #then throws", async () => {
    const { deps, counts } = makeHarness({ probeQueue: [false, false] })
    await expect(ensureDaemonRunning(PATHS, deps, { readyTimeoutMs: 300, pollIntervalMs: 100 })).rejects.toBeInstanceOf(
      DaemonUnreachableError,
    )
    expect(counts.spawn).toBe(1)
  })

  it("#given daemon probing is pending #when startup is aborted #then ensure settles without spawning", async () => {
    const controller = new AbortController()
    const probeStarted = deferred()
    const probeRelease = deferred()
    let probeCount = 0
    let spawnCount = 0
    let observedSignal: AbortSignal | undefined
    const deps: EnsureDaemonDeps = {
      probe: async (_paths, signal?: AbortSignal) => {
        probeCount += 1
        observedSignal = signal
        if (probeCount !== 1) return true
        probeStarted.resolve()
        await probeRelease.promise
        return false
      },
      spawnDaemon: () => {
        spawnCount += 1
      },
      sleep: () => Promise.resolve(),
      now: () => 0,
    }
    const ensure = ensureDaemonRunning(PATHS, deps, { signal: controller.signal })
    await probeStarted.promise

    controller.abort()
    const settledBeforeProbeRelease = await settlesWithin(ensure, 100)
    probeRelease.resolve()
    const outcome = await ensure.then(
      () => null,
      (error: unknown) => error,
    )

    expect(settledBeforeProbeRelease).toBe(true)
    expect(outcome).toBeInstanceOf(Error)
    if (!(outcome instanceof Error)) throw new Error("ensure did not reject with an Error")
    expect(outcome.name).toBe("AbortError")
    expect(probeCount).toBe(1)
    expect(spawnCount).toBe(0)
    expect(observedSignal).toBe(controller.signal)
  })

  it("#given a caller aborts after spawning #when another caller ensures the same daemon #then no spawn cooldown blocks it", async () => {
    // given
    const paths = daemonTestPaths(join(tmpdir(), "lsp-cooldown-abort"))
    const controller = new AbortController()
    let spawns = 0
    const deps: EnsureDaemonDeps = {
      probe: async () => spawns >= 2,
      spawnDaemon: () => {
        spawns += 1
        controller.abort()
      },
      sleep: () => Promise.resolve(),
      now: () => 0,
    }
    await expect(ensureDaemonRunning(paths, deps, { signal: controller.signal })).rejects.toMatchObject({
      name: "AbortError",
    })
    // when
    const second = ensureDaemonRunning(paths, deps)
    // then
    await expect(second).resolves.toBeUndefined()
    expect(spawns).toBe(2)
  })

  it("#given concurrent callers for the same endpoint #when ensure runs #then startup dedupes to a single spawn", async () => {
    // given
    const paths = daemonTestPaths(join(tmpdir(), "lsp-single-flight"))
    const gate = deferred()
    let spawns = 0
    let ready = false
    const deps: EnsureDaemonDeps = {
      probe: async () => ready,
      spawnDaemon: () => {
        spawns += 1
      },
      sleep: async () => {
        await gate.promise
        ready = true
      },
      now: () => 0,
    }
    // when
    const calls = [
      ensureDaemonRunning(paths, deps, { readyTimeoutMs: 500 }),
      ensureDaemonRunning(paths, deps, { readyTimeoutMs: 500 }),
      ensureDaemonRunning(paths, deps, { readyTimeoutMs: 500 }),
    ]
    await Promise.resolve()
    gate.resolve()
    // then
    await expect(Promise.all(calls)).resolves.toEqual([undefined, undefined, undefined])
    expect(spawns).toBe(1)
  })
})
function deferred(): { readonly promise: Promise<void>; resolve(): void } {
  let resolvePromise: (() => void) | undefined
  const promise = new Promise<void>((resolve) => {
    resolvePromise = resolve
  })
  return { promise, resolve: () => resolvePromise?.() }
}

async function settlesWithin(promise: Promise<unknown>, timeoutMs: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise.then(
        () => true,
        () => true,
      ),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMs)
        timer.unref()
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}
