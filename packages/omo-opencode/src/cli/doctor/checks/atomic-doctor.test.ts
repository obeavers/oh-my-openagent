import { afterEach, describe, expect, test } from "bun:test"
import { execFile } from "node:child_process"
import { mkdtemp, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"
import { brokerPaths, type BrokerPaths } from "@oh-my-opencode/atomic-broker"
import {
  AtomicError,
  atomicEnvironment,
  createAtomicClient,
  type AtomicProbe,
  type AtomicSpawnRequest,
} from "@oh-my-opencode/atomic-core"

const execFileAsync = promisify(execFile)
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
        "linux",
      )

      // then
      expect(result.healthy).toBe(false)
      expect(result.details).toContain("Broker journal: queued=0, in_flight=0, parked=0, abandoned=2")
    } finally {
      if (previous === undefined) delete process.env.OMO_ATOMIC_BROKER_DIR
      else process.env.OMO_ATOMIC_BROKER_DIR = previous
    }
  })

  test("#given an offline broker #when atomicBrokerDetails inspects transport #then it passes sanitized atomicEnvironment instead of raw process.env", async () => {
    // given
    const directory = await workspace()
    await Bun.write(join(directory, ".atomic", "config.toml"), "")
    const previousSecret = process.env.OMO_TEST_SECRET_TOKEN
    process.env.OMO_TEST_SECRET_TOKEN = "should-not-leak"
    let capturedEnv: Readonly<Record<string, string | undefined>> | undefined
    const offline = async () => ({
      running: false as const,
      corrupt: false,
      queued: 0,
      inFlight: 0,
      parked: 0,
      abandoned: 0,
      uncertain: [],
      retained: [],
      queue: { items: [], leadUpdates: [] },
    })

    try {
      // when
      await atomicBrokerDetails(
        directory,
        { binary_path: undefined, broker: OmoAtomicSettingsSchema.parse({ enabled: true }).broker },
        offline,
        async (input) => {
          capturedEnv = input.environment
          return { requested: "cli" as const, active: "cli" as const }
        },
        "linux",
      )

      // then
      expect(capturedEnv).toBeDefined()
      expect(capturedEnv).not.toBe(process.env)
      expect(capturedEnv?.OMO_TEST_SECRET_TOKEN).toBeUndefined()
    } finally {
      if (previousSecret === undefined) delete process.env.OMO_TEST_SECRET_TOKEN
      else process.env.OMO_TEST_SECRET_TOKEN = previousSecret
    }
  })

  test("#given non-recorder Codex Atomic warn conditions #when checkCodexAtomic runs #then every warn cause populates actionable issues", async () => {
    // given
    const directory = await workspace()
    await Bun.write(join(directory, ".atomic", "config.toml"), "")
    const client = createAtomicClient({
      executable: join(directory, "atomic"),
      version,
      environment: {},
      spawn: async ({ args }) => {
        if (args[0] === "status") {
          return {
            kind: "exited",
            exitCode: 0,
            stdout: JSON.stringify({
              schema_version: 1,
              repository_root: directory,
              view: "dev",
              state: "A".repeat(52),
              clean: true,
              needs_reindex: true,
              stale_index_count: 1,
              entries: [],
            }),
            stderr: "",
          }
        }
        return { kind: "exited", exitCode: 1, stdout: "", stderr: "" }
      },
    })
    const staleMissingIdentity: Extract<AtomicProbe, { kind: "ready" }> = {
      kind: "ready",
      client,
      executable: client.executable,
      version,
      compatibility: client.compatibility,
      repositoryRoot: directory,
      currentView: "dev",
      identity: "missing",
      capabilities: { mutations: true, recording: true },
      hookInstalledAgents: [],
    }
    const unhealthyBroker = async () => ({
      running: false as const,
      corrupt: true,
      queued: 0,
      inFlight: 0,
      parked: 0,
      abandoned: 0,
      uncertain: [],
      retained: [],
      queue: { items: [], leadUpdates: [] },
    })

    // when
    const result = await checkCodexAtomic({
      cwd: directory,
      policy: policy({ recording: { enabled: false } }),
      probe: async () => staleMissingIdentity,
      inspectBroker: unhealthyBroker,
      readReceipts: async () => [{ session: "codex-1", pending: "stop", path: join(directory, "receipt.json") }],
      platform: "linux",
    })

    // then
    expect(result.status).toBe("warn")
    const titles = result.issues.map((issue) => issue.title)
    expect(titles).toContain("broker_unhealthy")
    expect(titles).toContain("identity_missing")
    expect(titles).toContain("stale_index")
    expect(titles).toContain("recording_pending")
    expect(result.issues.every((issue) => issue.description.length > 0)).toBe(true)
    expect(result.issues.find((issue) => issue.title === "identity_missing")?.description).toContain(
      "atomic identity new",
    )
    const staleDescription = result.issues.find((issue) => issue.title === "stale_index")?.description ?? ""
    expect(staleDescription).toContain("atomic query reindex")
    expect(staleDescription).toContain("stale marker")
    expect(staleDescription).not.toContain("paused")
  })

  test("#given Codex recording owner explicitly set to omo without native hooks #when checkCodexAtomic runs #then recording_owner_unknown is not raised", async () => {
    // given
    const directory = await workspace()

    // when
    const result = await checkCodexAtomic({
      cwd: directory,
      platform: "linux",
      policy: policy({ recording: { enabled: true, owner: "omo" } }),
      probe: async () => ready(directory, 0),
    })

    // then
    expect(result.issues.map((issue) => issue.title)).not.toContain("recording_owner_unknown")
    expect(result.details).toContain("Recording owner: omo (explicit opt-in)")
  })

  test("#given Codex recording owner is external, unavailable, or conflicts with native hooks #when checkCodexAtomic runs #then each state is formatted distinctly", async () => {
    // given
    const directory = await workspace()

    // when
    const external = await checkCodexAtomic({
      cwd: directory,
      platform: "linux",
      policy: policy({ recording: { enabled: true, owner: "external" } }),
      probe: async () => ready(directory, 0),
    })
    const unavailable = await checkCodexAtomic({
      cwd: directory,
      platform: "win32",
      policy: policy({ recording: { enabled: true, owner: "omo" } }),
      probe: async () => ready(directory, 0),
    })
    const conflict = await checkCodexAtomic({
      cwd: directory,
      platform: "linux",
      policy: policy({ recording: { enabled: true, owner: "omo" } }),
      probe: async () => ({ ...ready(directory, 0), hookInstalledAgents: ["codex"] }),
    })

    // then
    expect(external.details).toContain("Recording owner: external (recording.owner=external)")
    expect(external.issues.map((issue) => issue.title)).not.toContain("recording_owner_unknown")
    expect(unavailable.details).toContain(
      "Recording owner: unavailable (unsupported platform, capability, or missing identity)",
    )
    expect(unavailable.issues.map((issue) => issue.title)).not.toContain("recording_owner_unknown")
    expect(conflict.details).toContain("Recording owner: conflict (recording_owner_conflict)")
    expect(conflict.issues.map((issue) => issue.title)).toContain("recording_owner_conflict")
    expect(conflict.issues.map((issue) => issue.title)).not.toContain("recording_owner_unknown")
  })

  test("#given custom isolation.sandbox_root #when atomicBrokerDetails resolves broker paths #then sandboxRoot is forwarded to brokerPaths", async () => {
    // given
    const directory = await workspace()
    const customSandboxRoot = await workspace()
    await Bun.write(join(directory, ".atomic", "config.toml"), "")
    let inspectedPaths: BrokerPaths | undefined
    const settings = OmoAtomicSettingsSchema.parse({
      enabled: true,
      isolation: { sandbox_root: customSandboxRoot },
    })
    const offline = async (paths: BrokerPaths) => {
      inspectedPaths = paths
      return {
        running: false as const,
        corrupt: false,
        queued: 0,
        inFlight: 0,
        parked: 0,
        abandoned: 0,
        uncertain: [],
        retained: [],
        queue: { items: [], leadUpdates: [] },
      }
    }

    // when
    await atomicBrokerDetails(
      directory,
      settings,
      offline,
      async () => ({ requested: "cli" as const, active: "cli" as const }),
      "linux",
    )

    // then
    const environment = atomicEnvironment(process.env)
    if (process.env.OMO_ATOMIC_BROKER_DIR) environment.OMO_ATOMIC_BROKER_DIR = process.env.OMO_ATOMIC_BROKER_DIR
    const expectedWithSandbox = await brokerPaths({
      repository: directory,
      binaryPath: settings.binary_path,
      environment,
      sandboxRoot: customSandboxRoot,
    })
    const defaultWithoutSandbox = await brokerPaths({
      repository: directory,
      binaryPath: settings.binary_path,
      environment,
    })
    expect(inspectedPaths?.key).toBe(expectedWithSandbox.key)
    expect(inspectedPaths?.key).not.toBe(defaultWithoutSandbox.key)
  })

  test("#given a stale Atomic index #when checkAtomic runs #then stale_index explains injection continues with a stale marker", async () => {
    // given
    const directory = await workspace()
    await Bun.write(join(directory, ".atomic", "config.toml"), "")
    const client = createAtomicClient({
      executable: join(directory, "atomic"),
      version,
      environment: {},
      spawn: async ({ args }) => {
        if (args[0] === "status") {
          return {
            kind: "exited",
            exitCode: 0,
            stdout: JSON.stringify({
              schema_version: 1,
              repository_root: directory,
              view: "dev",
              state: "A".repeat(52),
              clean: true,
              needs_reindex: true,
              stale_index_count: 1,
              entries: [],
            }),
            stderr: "",
          }
        }
        return { kind: "exited", exitCode: 1, stdout: "", stderr: "" }
      },
    })
    const probe = async (): Promise<Extract<AtomicProbe, { kind: "ready" }>> => ({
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
    })

    // when
    const result = await checkAtomic({ cwd: directory, policy: policy({}), probe })

    // then
    const staleIssue = result.issues.find((issue) => issue.title === "stale_index")
    expect(staleIssue).toBeDefined()
    expect(staleIssue?.description).toContain("stale marker")
    expect(staleIssue?.description).toContain("atomic query reindex")
    expect(staleIssue?.description).not.toContain("paused")
  })
  test("#given OMO_PROFILE is set #when atomicBrokerDetails resolves broker paths #then profile is forwarded to brokerPaths", async () => {
    // given
    const directory = await workspace()
    await Bun.write(join(directory, ".atomic", "config.toml"), "")
    const previousProfile = process.env.OMO_PROFILE
    process.env.OMO_PROFILE = "staging-profile"
    let inspectedPaths: BrokerPaths | undefined
    const settings = OmoAtomicSettingsSchema.parse({ enabled: true })
    const offline = async (paths: BrokerPaths) => {
      inspectedPaths = paths
      return {
        running: false as const,
        corrupt: false,
        queued: 0,
        inFlight: 0,
        parked: 0,
        abandoned: 0,
        uncertain: [],
        retained: [],
        queue: { items: [], leadUpdates: [] },
      }
    }

    try {
      // when
      await atomicBrokerDetails(
        directory,
        settings,
        offline,
        async () => ({ requested: "cli" as const, active: "cli" as const }),
        "linux",
      )

      // then
      const environment = atomicEnvironment(process.env)
      if (process.env.OMO_ATOMIC_BROKER_DIR) environment.OMO_ATOMIC_BROKER_DIR = process.env.OMO_ATOMIC_BROKER_DIR
      const expectedWithProfile = await brokerPaths({
        repository: directory,
        binaryPath: settings.binary_path,
        environment,
        profile: "staging-profile",
      })
      const withoutProfile = await brokerPaths({
        repository: directory,
        binaryPath: settings.binary_path,
        environment,
      })
      expect(inspectedPaths?.key).toBe(expectedWithProfile.key)
      expect(inspectedPaths?.key).not.toBe(withoutProfile.key)
    } finally {
      if (previousProfile === undefined) delete process.env.OMO_PROFILE
      else process.env.OMO_PROFILE = previousProfile
    }
  })

  test("#given auto transport fallback without reason #when atomicBrokerDetails renders #then it prints a clean fallback line without undefined", async () => {
    // given
    const directory = await workspace()
    await Bun.write(join(directory, ".atomic", "config.toml"), "")
    const offline = async () => ({
      running: false as const,
      corrupt: false,
      queued: 0,
      inFlight: 0,
      parked: 0,
      abandoned: 0,
      uncertain: [],
      retained: [],
      queue: { items: [], leadUpdates: [] },
    })

    // when
    const result = await atomicBrokerDetails(
      directory,
      { binary_path: undefined, broker: OmoAtomicSettingsSchema.parse({ enabled: true }).broker },
      offline,
      async () => ({ requested: "auto" as const, active: "cli" as const }),
      "linux",
    )

    // then
    expect(result.details).toContain("Atomic transport: cli (auto; libatomic unavailable)")
    expect(result.details.join("\n")).not.toContain("undefined")
    expect(result.transportFallbackWarning).toBeUndefined()
  })

  test("#given unauthorized project atomic.enabled without user authorization #when doctor runs #then both OpenCode and Codex checks warn instead of silently skipping", async () => {
    // given
    const directory = await workspace()
    const unauthorizedPolicy = {
      authorized: false,
      settings: OmoAtomicSettingsSchema.parse({ enabled: false }),
      diagnostics: [
        {
          kind: "unauthorized-setting" as const,
          message: `Ignored atomic.enabled in ${join(directory, ".omo", "omo.jsonc")}: only the user config may set it`,
          path: join(directory, ".omo", "omo.jsonc"),
          issuePaths: ["atomic.enabled"],
        },
      ],
    }

    // when
    const opencodeResult = await checkAtomic({ cwd: directory, policy: unauthorizedPolicy })
    const codexResult = await checkCodexAtomic({ cwd: directory, policy: unauthorizedPolicy })

    // then
    expect(opencodeResult.status).toBe("warn")
    expect(opencodeResult.issues.map((issue) => issue.title)).toContain("unauthorized_project_atomic")
    expect(opencodeResult.details?.[0]).toContain("atomic.enabled")
    expect(codexResult.status).toBe("warn")
    expect(codexResult.issues.map((issue) => issue.title)).toContain("unauthorized_project_atomic")
    expect(codexResult.details?.[0]).toContain("atomic.enabled")
  })

  test("#given explicit napi transport fallback #when atomicBrokerDetails runs #then transportFallbackWarning is emitted", async () => {
    // given
    const directory = await workspace()
    await Bun.write(join(directory, ".atomic", "config.toml"), "")
    const offline = async () => ({
      running: false as const,
      corrupt: false,
      queued: 0,
      inFlight: 0,
      parked: 0,
      abandoned: 0,
      uncertain: [],
      retained: [],
      queue: { items: [], leadUpdates: [] },
    })

    // when
    const result = await atomicBrokerDetails(
      directory,
      {
        binary_path: undefined,
        broker: OmoAtomicSettingsSchema.parse({ enabled: true, broker: { transport: "napi" } }).broker,
      },
      offline,
      async () => ({ requested: "napi" as const, active: "cli" as const, reason: "libatomic missing" }),
      "linux",
    )

    // then
    expect(result.transportFallbackWarning).toContain("napi")
    expect(result.transportFallbackWarning).toContain("cli")
    expect(result.transportFallbackWarning).toContain("libatomic missing")
  })

  test("#given an untracked .atomicignore alongside .atomic in Git #when checkAtomic runs #then .atomicignore is never flagged as exposed metadata", async () => {
    // given
    const directory = await workspace()
    await execFileAsync("git", ["init"], { cwd: directory })
    await Bun.write(join(directory, ".atomicignore"), "*.log\n")
    await Bun.write(join(directory, ".atomic", "config.toml"), "")
    const client = createAtomicClient({
      executable: join(directory, "atomic"),
      version: { major: 0, minor: 23, patch: 0, text: "0.23.0" },
      environment: {},
      spawn: async ({ args }) => {
        if (args[0] === "status") {
          return {
            kind: "exited",
            exitCode: 0,
            stdout: JSON.stringify({
              schema_version: 1,
              repository_root: directory,
              view: "dev",
              state: "A".repeat(52),
              clean: true,
              needs_reindex: false,
              stale_index_count: 0,
              entries: [],
            }),
            stderr: "",
          }
        }
        return { kind: "exited", exitCode: 1, stdout: "", stderr: "" }
      },
    })
    const probe = async (): Promise<Extract<AtomicProbe, { kind: "ready" }>> => ({
      kind: "ready",
      client,
      executable: client.executable,
      version: { major: 0, minor: 23, patch: 0, text: "0.23.0" },
      compatibility: client.compatibility,
      repositoryRoot: directory,
      currentView: "dev",
      identity: "present",
      capabilities: { mutations: true, recording: true },
      hookInstalledAgents: [],
    })

    // when
    const result = await checkAtomic({ cwd: directory, policy: policy({}), probe })

    // then
    const metadataLine = result.details?.find((line) =>
      line.startsWith("Atomic metadata untracked and unignored in Git:"),
    )
    expect(metadataLine).toBeDefined()
    expect(metadataLine).toContain(".atomic/")
    expect(metadataLine).not.toContain(".atomicignore")
  })

  test("#given span_migration_required from probe or status #when doctor runs #then atomic doctor migrate-spans recovery hint is surfaced", async () => {
    // given
    const directory = await workspace()
    const spanError = new AtomicError("span_migration_required", {
      operation: "status",
      sideEffectsPossible: false,
    })
    const probeUnavailable = async (): Promise<AtomicProbe> => ({
      kind: "unavailable",
      error: spanError,
    })
    const statusClient = createAtomicClient({
      executable: join(directory, "atomic"),
      version: { major: 0, minor: 23, patch: 0, text: "0.23.0" },
      environment: {},
      spawn: async ({ args }) => {
        if (args[0] === "status") {
          return {
            kind: "exited",
            exitCode: 1,
            stdout: "",
            stderr: "Error: legacy v2 spans require migration; run atomic doctor migrate-spans",
          }
        }
        return { kind: "exited", exitCode: 1, stdout: "", stderr: "" }
      },
    })
    const readyProbe = async (): Promise<Extract<AtomicProbe, { kind: "ready" }>> => ({
      kind: "ready",
      client: statusClient,
      executable: statusClient.executable,
      version: { major: 0, minor: 23, patch: 0, text: "0.23.0" },
      compatibility: statusClient.compatibility,
      repositoryRoot: directory,
      currentView: "dev",
      identity: "present",
      capabilities: { mutations: true, recording: true },
      hookInstalledAgents: [],
    })

    // when
    const fromProbe = await checkAtomic({ cwd: directory, policy: policy({}), probe: probeUnavailable })
    const fromStatus = await checkAtomic({ cwd: directory, policy: policy({}), probe: readyProbe })
    const fromCodexStatus = await checkCodexAtomic({
      cwd: directory,
      policy: policy({ recording: { enabled: false } }),
      probe: readyProbe,
    })

    // then
    expect(fromProbe.issues.find((i) => i.title === "span_migration_required")?.description).toContain(
      "atomic doctor migrate-spans",
    )
    expect(fromProbe.details?.some((d) => d.includes("atomic doctor migrate-spans"))).toBe(true)
    expect(fromStatus.issues.find((i) => i.title === "span_migration_required")?.description).toContain(
      "atomic doctor migrate-spans",
    )
    expect(fromStatus.details?.some((d) => d.includes("atomic doctor migrate-spans"))).toBe(true)
    expect(fromCodexStatus.issues.find((i) => i.title === "span_migration_required")?.description).toContain(
      "atomic doctor migrate-spans",
    )
    expect(fromCodexStatus.details?.some((d) => d.includes("atomic doctor migrate-spans"))).toBe(true)
  })

  test("#given an Atomic v0.23.0 client with supportsCapability #when atomicCapabilityDetails runs #then review and span migration capabilities are reported", async () => {
    // given
    const client = {
      capabilityTable: async () =>
        [
          ["review", true],
          ["doctor_migrate_spans", true],
        ] as const,
      supportsCapability: async (name: string) => name === "review_from_to" || name === "review_publish",
    }

    // when
    const details = await atomicCapabilityDetails(client, AbortSignal.timeout(1000))

    // then
    expect(details).toEqual([
      "Capability review: true",
      "Capability doctor_migrate_spans: true",
      "Capability review_from_to: true",
      "Capability review_publish: true",
    ])
  })
})
