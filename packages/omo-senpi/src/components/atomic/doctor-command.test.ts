import { describe, expect, test } from "bun:test"
import { AtomicError, type AtomicClient } from "@oh-my-opencode/atomic-core"
import { OmoAtomicSettingsSchema } from "@oh-my-opencode/omo-config-core"
import { FakeExtensionAPI } from "../../../test-support/fake-extension-api"
import { registerAtomicDoctorCommand, runAtomicDoctor, type AtomicDoctorCommandDeps } from "./doctor-command"

function makeClient(overrides?: {
  readonly version?: AtomicClient["version"]
  readonly status?: AtomicClient["status"]
  readonly supportsCapability?: AtomicClient["supportsCapability"]
}): AtomicDoctorCommandDeps["client"] {
  return {
    version: overrides?.version ?? { major: 0, minor: 23, patch: 0, text: "0.23.0" },
    status:
      overrides?.status ??
      (async () => ({
        schema_version: 1 as const,
        repository_root: "/repo",
        view: "dev",
        state: "S1",
        clean: true,
        entries: [],
        needs_reindex: false,
        stale_index_count: 0,
      })),
    capabilityTable: async () => [],
    supportsCapability: overrides?.supportsCapability ?? (async () => true),
  }
}

describe("atomic doctor command", () => {
  test("#given a healthy 0.23 repo #when runAtomicDoctor runs #then it reports info level and all diagnostic sections", async () => {
    // given
    const settings = OmoAtomicSettingsSchema.parse({ enabled: true })

    // when
    const output = await runAtomicDoctor({
      client: makeClient(),
      repositoryRoot: "/repo",
      currentView: "dev",
      identity: "present",
      settings,
      environment: {},
      brokerHealth: async () => ({ healthy: true, detail: "pid 123" }),
      recordingJournal: async () => [],
      inspectAdoption: async () => ({
        isGitRepo: true,
        trackedCount: 10,
        unrecordedCount: 0,
        unrecordedSample: [],
        exposedMetadata: [],
      }),
    })

    // then
    expect(output.level).toBe("info")
    expect(output.issues).toEqual([])
    const joined = output.lines.join("\n")
    expect(joined).toContain("Atomic doctor (0.23.0)")
    expect(joined).toContain("Identity: present")
    expect(joined).toContain("intent_policy=require_started")
    expect(joined).toContain("review=yes")
    expect(joined).toContain("Broker: healthy")
    expect(joined).toContain("Recording journal: 0 pending")
    expect(joined).toContain("Git adoption: 0 unrecorded tracked file(s); exposed metadata: none")
  })

  test("#given span_migration_required, missing identity, unhealthy broker, pending journal, and exposed metadata #when runAtomicDoctor runs #then it reports warning level with actionable issues", async () => {
    // given
    const settings = OmoAtomicSettingsSchema.parse({
      enabled: true,
      isolation: { intent_policy: "auto_kickoff", audit: { enabled: true, block_on: "high" } },
    })

    // when
    const output = await runAtomicDoctor({
      client: makeClient({
        version: { major: 0, minor: 22, patch: 1, text: "0.22.1" },
        status: async () => {
          throw new AtomicError("span_migration_required", {
            operation: "status",
            sideEffectsPossible: false,
            message: "Repository requires span migration.",
          })
        },
        supportsCapability: async () => false,
      }),
      repositoryRoot: "/repo",
      currentView: "main",
      identity: "missing",
      settings,
      environment: {},
      brokerHealth: async () => ({ healthy: false, detail: "socket refused" }),
      recordingJournal: async () => [{ state: "in_flight" }, { state: "done" }],
    })

    // then
    expect(output.level).toBe("warning")
    expect(output.issues.some((issue) => issue.startsWith("identity_missing:"))).toBe(true)
    expect(output.issues.some((issue) => issue.startsWith("span_migration_required:"))).toBe(true)
    expect(output.issues.some((issue) => issue.startsWith("broker_unhealthy:"))).toBe(true)
    expect(output.issues.some((issue) => issue.startsWith("recording_pending:"))).toBe(true)
    const joined = output.lines.join("\n")
    expect(joined).toContain("Upgrade Atomic to 0.23.0+")
    expect(joined).toContain("intent_policy=auto_kickoff")
    expect(joined).toContain("block_on=high")
  })

  test("#given stale index and Git adoption gaps #when /atomic-doctor runs #then UI receives warning notification listing issues", async () => {
    // given
    const pi = new FakeExtensionAPI()
    const notices: Array<{ readonly message: string; readonly type?: string }> = []
    registerAtomicDoctorCommand(pi, {
      client: makeClient({
        status: async () => ({
          schema_version: 1 as const,
          repository_root: "/repo",
          view: "dev",
          state: "S1",
          clean: false,
          entries: [{ path: "src/app.ts", status: "untracked", code: "?", details: null }],
          needs_reindex: true,
          stale_index_count: 1,
        }),
      }),
      repositoryRoot: "/repo",
      currentView: "dev",
      identity: "present",
      settings: OmoAtomicSettingsSchema.parse({ enabled: true }),
      environment: {},
      recordingJournal: async () => [],
      inspectAdoption: async () => ({
        isGitRepo: true,
        trackedCount: 5,
        unrecordedCount: 2,
        unrecordedSample: ["src/app.ts"],
        exposedMetadata: [".atomic/"],
      }),
    })
    const command = pi.commands.find((entry) => entry.name === "atomic-doctor")
    const handler = command?.options["handler"]
    if (typeof handler !== "function") throw new Error("atomic-doctor command not registered")

    // when
    await (handler as (args: string, ctx: unknown) => Promise<void>)("", {
      ui: {
        notify: (message: string, type?: string) => {
          notices.push({ message, type })
        },
      },
    })

    // then
    expect(notices).toHaveLength(1)
    expect(notices[0]?.type).toBe("warning")
    expect(notices[0]?.message).toContain("stale_index:")
    expect(notices[0]?.message).toContain("git_unrecorded:")
    expect(notices[0]?.message).toContain("git_exposed_metadata:")
  })
})
