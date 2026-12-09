import { describe, expect, test } from "bun:test"
import { setTimeout as delay } from "node:timers/promises"
import type { AtomicReadyProbe } from "../../../../../atomic-core/src/index"
import { OmoAtomicSettingsSchema } from "../../../../../omo-config-core/src/index"
import { runBoundedStopEnrich } from "./stop-enrich"

function makeProbe(overrides: {
  readonly mutations?: boolean
  readonly identity?: "present" | "missing"
  readonly supported?: boolean
  readonly turns?: Array<{ readonly change_hashes: string[]; readonly absorbed_into?: string }>
  readonly onEnrich?: (changes: readonly string[]) => Promise<void>
}): AtomicReadyProbe {
  const client = {
    queryEnrichSupported: async () => overrides.supported ?? true,
    sessionShow: async () => [
      { session_id: "ses-1", turn_count: overrides.turns?.length ?? 1 },
      (overrides.turns ?? [{ change_hashes: ["HASH1", "HASH2"] }]).map((turn, index) => ({
        session_id: "ses-1",
        turn_number: index + 1,
        change_hashes: turn.change_hashes,
        ...(turn.absorbed_into === undefined ? {} : { absorbed_into: turn.absorbed_into }),
      })),
    ],
    queryEnrich: async (call: { readonly changes?: readonly string[] }) => {
      if (overrides.onEnrich) await overrides.onEnrich(call.changes ?? [])
      return { enriched: call.changes?.length ?? 0 }
    },
  }
  return {
    kind: "ready",
    client: client as unknown as AtomicReadyProbe["client"],
    executable: "atomic",
    version: { major: 0, minor: 23, patch: 0, text: "0.23.0" },
    compatibility: "supported",
    repositoryRoot: "/tmp/repo",
    currentView: "main",
    identity: overrides.identity ?? "present",
    capabilities: { mutations: overrides.mutations ?? true, recording: true },
    hookInstalledAgents: [],
  }
}

describe("Codex Atomic Stop enrich", () => {
  test("#given enrich is disabled or mutations are refused #when runBoundedStopEnrich runs #then it skips without invoking enrich", async () => {
    // given
    const enrichedCalls: string[][] = []
    const disabledPolicy = {
      authorized: true,
      settings: OmoAtomicSettingsSchema.parse({ enabled: true, enrich: { enabled: false } }),
      diagnostics: [],
    }
    const enabledPolicy = {
      authorized: true,
      settings: OmoAtomicSettingsSchema.parse({ enabled: true, enrich: { enabled: true } }),
      diagnostics: [],
    }

    // when
    const disabled = await runBoundedStopEnrich({
      sessionId: "ses-1",
      cwd: "/tmp/repo",
      probe: makeProbe({ onEnrich: async (changes) => void enrichedCalls.push([...changes]) }),
      policy: disabledPolicy,
      platform: "darwin",
    })
    const missingIdentity = await runBoundedStopEnrich({
      sessionId: "ses-1",
      cwd: "/tmp/repo",
      probe: makeProbe({ identity: "missing", onEnrich: async (changes) => void enrichedCalls.push([...changes]) }),
      policy: enabledPolicy,
      platform: "darwin",
    })

    // then
    expect(disabled).toEqual({ outcome: "skipped", enriched: [] })
    expect(missingIdentity).toEqual({ outcome: "skipped", enriched: [] })
    expect(enrichedCalls).toEqual([])
  })

  test("#given a settled omo-recorded session #when runBoundedStopEnrich runs twice #then unseen hashes are enriched once and previously enriched hashes are deduplicated", async () => {
    // given
    const enrichedCalls: string[][] = []
    const policy = {
      authorized: true,
      settings: OmoAtomicSettingsSchema.parse({ enabled: true, enrich: { enabled: true } }),
      diagnostics: [],
    }
    const probe = makeProbe({
      turns: [{ change_hashes: ["HASH1", "HASH2"], absorbed_into: "ABSORBED1" }],
      onEnrich: async (changes) => {
        enrichedCalls.push([...changes])
      },
    })
    const recording = {
      flush: async () => ({
        started: true,
        ended: false,
        turnOpen: false,
        correlation: "complete" as const,
        pending: 0,
        blocked: false,
        ackedVerbs: ["stop"],
      }),
    }

    // when
    const first = await runBoundedStopEnrich({
      sessionId: "ses-1",
      cwd: "/tmp/repo",
      probe,
      policy,
      recording,
      previouslyEnriched: ["HASH1"],
      platform: "darwin",
    })
    const second = await runBoundedStopEnrich({
      sessionId: "ses-1",
      cwd: "/tmp/repo",
      probe,
      policy,
      recording,
      previouslyEnriched: first.enriched,
      platform: "darwin",
    })

    // then
    expect(first.outcome).toBe("enriched")
    expect(first.enriched).toEqual(["HASH1", "HASH2", "ABSORBED1"])
    expect(enrichedCalls).toEqual([["HASH2", "ABSORBED1"]])
    expect(second.outcome).toBe("skipped")
    expect(second.enriched).toEqual(["HASH1", "HASH2", "ABSORBED1"])
  })

  test("#given an enrich call that hangs past budgetMs #when runBoundedStopEnrich runs #then it bounds time, logs timeout, and disposes scheduler", async () => {
    // given
    const logged: Array<{ hook: string; error: unknown }> = []
    let disposed = false
    const policy = {
      authorized: true,
      settings: OmoAtomicSettingsSchema.parse({ enabled: true, enrich: { enabled: true } }),
      diagnostics: [],
    }

    // when
    const result = await runBoundedStopEnrich({
      sessionId: "ses-hang",
      cwd: "/tmp/repo",
      probe: makeProbe({}),
      policy,
      budgetMs: 25,
      platform: "darwin",
      logError: async (hook, error) => {
        logged.push({ hook, error })
      },
      createScheduler: () => ({
        recorded: () => undefined,
        flush: () => delay(500, undefined, { ref: false }),
        dispose: () => {
          disposed = true
        },
      }),
    })

    // then
    expect(result.outcome).toBe("timed_out")
    expect(disposed).toBe(true)
    expect(logged).toHaveLength(1)
    expect(logged[0]?.hook).toBe("stop-enrich")
  })
})
