import { describe, expect, test } from "bun:test"

import { OmoAtomicSettingsSchema } from "@oh-my-opencode/omo-config-core"

import { createReplaySpawn, exited, readFixture } from "./__fixtures__/replay-spawn"
import { createAtomicClient, createGitDisplacementGate } from "./index"
import type { AtomicSpawnOutcome } from "./process"

const SUPPORTED = { major: 0, minor: 22, patch: 1, text: "0.22.1" }
const repository = "/tmp/atomic-fixture/repo"

function gate(outcome: AtomicSpawnOutcome) {
  const replay = createReplaySpawn(() => outcome)
  const client = createAtomicClient({
    executable: "/opt/atomic/bin/atomic",
    spawn: replay.spawn,
    environment: {},
    version: SUPPORTED,
  })
  return { decide: createGitDisplacementGate(client), requests: replay.requests }
}

function settings(git_master: boolean, bridge: boolean) {
  return OmoAtomicSettingsSchema.parse({ enabled: true, displacement: { git_master }, git_bridge: { enabled: bridge } })
}

const verified = () => exited(readFixture("git-shim-verify.txt"))
const diverged = () => exited("", 1, "✗ layer worktree: physical worktree differs from the current Atomic view\n")

describe("createGitDisplacementGate", () => {
  test.each<[string, boolean, boolean]>([
    ["git_master off", false, true],
    ["the bridge off", true, false],
    ["both off", false, false],
  ])("#given %s #when deciding #then displacement is inactive and nothing is spawned", async (_, gitMaster, bridge) => {
    // given
    const { decide, requests } = gate(verified())

    // when
    const decision = await decide({ settings: settings(gitMaster, bridge), repository, view: "main" })

    // then
    expect(decision.active).toBe(false)
    expect(requests).toHaveLength(0)
  })

  test("#given mutations are refused #when deciding #then the refusal is the reason and nothing is spawned", async () => {
    // given
    const { decide, requests } = gate(verified())

    // when
    const decision = await decide({
      settings: settings(true, true),
      repository,
      view: "main",
      mutationRefusal: "identity_missing",
    })

    // then
    expect(decision).toEqual({ active: false, reason: "identity_missing" })
    expect(requests).toHaveLength(0)
  })

  test("#given both switches on and a verified shim #when deciding twice for one view #then it is active and verified once", async () => {
    // given
    const { decide, requests } = gate(verified())
    const request = { settings: settings(true, true), repository, view: "main" }

    // when
    const first = await decide(request)
    const second = await decide(request)

    // then
    expect(first).toEqual({ active: true, view: "main" })
    expect(second).toEqual(first)
    expect(requests.map((spawned) => spawned.args)).toEqual([["git", "shim", "verify", "--no-color"]])
  })

  test("#given a cached decision #when the view changes #then the shim is verified again", async () => {
    // given
    const { decide, requests } = gate(verified())
    const base = { settings: settings(true, true), repository }
    await decide({ ...base, view: "main" })

    // when
    const switched = await decide({ ...base, view: "omo-run-fixture" })

    // then
    expect(switched).toEqual({ active: true, view: "omo-run-fixture" })
    expect(requests).toHaveLength(2)
  })

  test("#given both switches on and a diverged checkout #when deciding #then displacement is inactive with the failure", async () => {
    // given
    const { decide, requests } = gate(diverged())
    const request = { settings: settings(true, true), repository, view: "main" }

    // when
    const decision = await decide(request)
    await decide(request)

    // then
    expect(decision).toEqual({ active: false, reason: "git shim verify failed: command_failed" })
    expect(requests).toHaveLength(1)
  })

  test("#given an Atomic-only repository with hasGit false and git_bridge off #when deciding #then displacement activates without spawning git shim verify", async () => {
    // given
    const { decide, requests } = gate(diverged())

    // when
    const decision = await decide({
      settings: settings(true, false),
      repository,
      view: "main",
      hasGit: false,
    })

    // then
    expect(decision).toEqual({ active: true, view: "main" })
    expect(requests).toHaveLength(0)
  })

  test("#given hasGit false with a mutationRefusal #when deciding #then displacement stays inactive without spawning", async () => {
    // given
    const { decide, requests } = gate(verified())

    // when
    const decision = await decide({
      settings: settings(true, false),
      repository,
      view: "main",
      hasGit: false,
      mutationRefusal: "identity_missing",
    })

    // then
    expect(decision).toEqual({ active: false, reason: "identity_missing" })
    expect(requests).toHaveLength(0)
  })

  test("#given a cached decision with state #when state changes on the same view #then the shim is verified again", async () => {
    // given
    const { decide, requests } = gate(verified())
    const base = { settings: settings(true, true), repository, view: "main" }
    await decide({ ...base, state: "STATE_A" })
    await decide({ ...base, state: "STATE_A" })

    // when
    const afterCommit = await decide({ ...base, state: "STATE_B" })

    // then
    expect(afterCommit).toEqual({ active: true, view: "main" })
    expect(requests).toHaveLength(2)
  })
})
