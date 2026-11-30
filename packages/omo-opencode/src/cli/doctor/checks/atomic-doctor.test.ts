import { afterEach, describe, expect, test } from "bun:test"
import { mkdtemp, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createAtomicClient, type AtomicProbe, type AtomicSpawnRequest } from "@oh-my-opencode/atomic-core"
import { OmoAtomicSettingsSchema } from "@oh-my-opencode/omo-config-core"
import { checkAtomic } from "./atomic"
import { atomicBrokerDetails } from "./atomic-broker"
import { atomicCapabilityDetails } from "./atomic-capability-details"
import { checkCodexAtomic } from "./codex-atomic"

const STEP_MS = 400
const version = { major: 0, minor: 22, patch: 1, text: "0.22.1" }
const directories: string[] = []

afterEach(async () => {
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true })
})

async function workspace() {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "omo-atomic-doctor-")))
  directories.push(directory)
  return directory
}

function delay(ms: number, signal?: AbortSignal) {
  return new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => resolve(true), ms)
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer)
        resolve(false)
      },
      { once: true },
    )
  })
}

function ready(directory: string, spawnDelayMs: number): Extract<AtomicProbe, { kind: "ready" }> {
  const client = createAtomicClient({
    executable: join(directory, "atomic"),
    version,
    environment: {},
    spawn: async (request: AtomicSpawnRequest) => {
      if (!(await delay(spawnDelayMs, request.signal))) return { kind: "cancelled" }
      return { kind: "exited", exitCode: 1, stdout: "", stderr: "failed" }
    },
  })
  return {
    kind: "ready",
    client,
    executable: client.executable,
    version,
    compatibility: client.compatibility,
    repositoryRoot: directory,
    currentView: "dev",
    identity: "present",
    capabilities: { mutations: true, recording: true },
    hookInstalledAgents: [],
  }
}

function policy(settings: Record<string, unknown>) {
  return { authorized: true, settings: OmoAtomicSettingsSchema.parse({ enabled: true, ...settings }), diagnostics: [] }
}

describe("Atomic doctor", () => {
  test("#given a probe and a status call that each use most of a step budget #when doctor runs #then neither is cancelled", async () => {
    // given
    const directory = await workspace()
    const probe = async ({ signal }: { readonly signal?: AbortSignal }) => {
      await delay(STEP_MS * 0.6, signal)
      return ready(directory, STEP_MS * 0.6)
    }

    // when
    const result = await checkAtomic({ cwd: directory, policy: policy({}), probe, stepTimeoutMs: STEP_MS })

    // then
    const titles = result.issues.map((issue) => issue.title)
    expect(titles).not.toContain("cancelled")
    expect(titles).toContain("command_failed")
  })

  test("#given a capability table that never settles #when details are read #then the doctor reports it unavailable", async () => {
    // given
    const client = { capabilityTable: () => new Promise<never>(() => {}) }

    // when
    const details = await atomicCapabilityDetails(client, AbortSignal.timeout(20))

    // then
    expect(details).toEqual(["Capability table: unavailable (timeout)"])
  })

  test("#given a capability table that throws #when details are read #then the doctor reports it unavailable", async () => {
    // given
    const client = { capabilityTable: () => Promise.reject(new TypeError("broken")) }

    // when
    const details = await atomicCapabilityDetails(client, AbortSignal.timeout(1000))

    // then
    expect(details).toEqual(["Capability table: unavailable (unexpected_error)"])
  })

  test("#given Codex recording enabled #when the Codex Atomic check warns #then it emits the recorder issue", async () => {
    // given
    const directory = await workspace()

    // when
    const result = await checkCodexAtomic({
      cwd: directory,
      policy: policy({ recording: { enabled: true } }),
      probe: async () => ready(directory, 0),
    })

    // then
    expect(result.status).toBe("warn")
    expect(result.issues.map((issue) => issue.title)).toContain("recording_owner_unknown")
  })

  test("#given an offline broker with abandoned journal entries #when broker details are read #then it is unhealthy", async () => {
    // given
    const directory = await workspace()
    await Bun.write(join(directory, ".atomic", "config.toml"), "")
    const brokerDir = await workspace()
    const previous = process.env.OMO_ATOMIC_BROKER_DIR
    process.env.OMO_ATOMIC_BROKER_DIR = brokerDir
    const offline = async () => ({
      running: false as const,
      corrupt: false,
      queued: 0,
      inFlight: 0,
      parked: 0,
      abandoned: 2,
      uncertain: [],
      retained: [],
      queue: { items: [], leadUpdates: [] },
    })

    try {
      // when
      const result = await atomicBrokerDetails(
        directory,
        { binary_path: undefined, broker: OmoAtomicSettingsSchema.parse({ enabled: true }).broker },
        offline,
        async () => ({ requested: "cli" as const, active: "cli" as const }),
      )

      // then
      expect(result.healthy).toBe(false)
      expect(result.details).toContain("Broker journal: queued=0, in_flight=0, parked=0, abandoned=2")
    } finally {
      if (previous === undefined) delete process.env.OMO_ATOMIC_BROKER_DIR
      else process.env.OMO_ATOMIC_BROKER_DIR = previous
    }
  })
})
