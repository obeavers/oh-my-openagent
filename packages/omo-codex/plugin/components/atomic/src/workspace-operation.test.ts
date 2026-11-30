import { afterEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { AtomicError } from "../../../../../atomic-core/src/index"
import type { CodexBackendInvocation } from "./runtime-probe"
import { runWorkspace } from "./workspace-operation"

const originalHome = process.env["HOME"]
const originalUserProfile = process.env["USERPROFILE"]
const originalOmoProfile = process.env["OMO_PROFILE"]
const roots: string[] = []

afterEach(() => {
  if (originalHome === undefined) delete process.env["HOME"]
  else process.env["HOME"] = originalHome
  if (originalUserProfile === undefined) delete process.env["USERPROFILE"]
  else process.env["USERPROFILE"] = originalUserProfile
  if (originalOmoProfile === undefined) delete process.env["OMO_PROFILE"]
  else process.env["OMO_PROFILE"] = originalOmoProfile
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function setupUserConfig(atomic: Record<string, unknown>) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "omo-atomic-workspace-op-")))
  roots.push(root)
  const home = join(root, "home")
  mkdirSync(join(home, ".omo"), { recursive: true })
  writeFileSync(join(home, ".omo", "omo.jsonc"), JSON.stringify({ "[codex]": { atomic } }))
  process.env["HOME"] = home
  process.env["USERPROFILE"] = home
  delete process.env["OMO_PROFILE"]

  const team = "8f229093-f02d-455f-a368-5b8e5c127cb6"
  const teamDir = join(root, "team")
  mkdirSync(join(teamDir, ".team.lock"), { recursive: true })
  writeFileSync(join(teamDir, "team.json"), JSON.stringify({ teamId: team }))
  writeFileSync(join(teamDir, ".team.lock", "owner.json"), JSON.stringify({ pid: process.ppid }))

  return { team, teamDir }
}

function stubInvocation() {
  const calls: string[] = []
  const invocation: CodexBackendInvocation = {
    async get(cwd) {
      calls.push(cwd)
      throw new AtomicError("broker_unavailable", { operation: "fixture backend", sideEffectsPossible: false })
    },
    async close() {
      return undefined
    },
  }
  return { calls, invocation }
}

function runRequest(team: string, teamDir: string) {
  return {
    operation: "run" as const,
    team,
    member: "A",
    teamDir,
    intent: "REPO::lead::1",
    prompt: "Execute the assigned slice.",
    transport: "codex_app" as const,
  }
}

describe("Codex Atomic workspace-operation isolation policy", () => {
  test("#given isolation.enabled is false #when policy and run execute #then policy is disabled and run refuses without probing backend", async () => {
    // given
    const { team, teamDir } = setupUserConfig({
      enabled: true,
      isolation: { enabled: false, teams: true },
    })
    const { calls, invocation } = stubInvocation()

    // when
    const policyResult = await runWorkspace({ operation: "policy" }, async () => undefined, invocation)
    const runFailure = await runWorkspace(runRequest(team, teamDir), async () => undefined, invocation).then(
      () => undefined,
      (error: unknown) => error,
    )

    // then
    expect(policyResult).toEqual({ enabled: false })
    expect(runFailure).toBeInstanceOf(AtomicError)
    expect(runFailure instanceof AtomicError && runFailure.code).toBe("unsupported_capability")
    expect(runFailure instanceof AtomicError && runFailure.sideEffectsPossible).toBe(false)
    expect(calls).toEqual([])
  })

  test("#given isolation.teams is false #when policy and run execute #then policy is disabled and run refuses without probing backend", async () => {
    // given
    const { team, teamDir } = setupUserConfig({
      enabled: true,
      isolation: { enabled: true, teams: false },
    })
    const { calls, invocation } = stubInvocation()

    // when
    const policyResult = await runWorkspace({ operation: "policy" }, async () => undefined, invocation)
    const runFailure = await runWorkspace(runRequest(team, teamDir), async () => undefined, invocation).then(
      () => undefined,
      (error: unknown) => error,
    )

    // then
    expect(policyResult).toEqual({ enabled: false })
    expect(runFailure).toBeInstanceOf(AtomicError)
    expect(runFailure instanceof AtomicError && runFailure.code).toBe("unsupported_capability")
    expect(runFailure instanceof AtomicError && runFailure.sideEffectsPossible).toBe(false)
    expect(calls).toEqual([])
  })

  test("#given isolation.enabled and isolation.teams are true #when policy and run execute #then policy is enabled and run reaches backend invocation", async () => {
    // given
    const { team, teamDir } = setupUserConfig({
      enabled: true,
      isolation: { enabled: true, teams: true },
    })
    const { calls, invocation } = stubInvocation()

    // when
    const policyResult = await runWorkspace({ operation: "policy" }, async () => undefined, invocation)
    const runFailure = await runWorkspace(runRequest(team, teamDir), async () => undefined, invocation).then(
      () => undefined,
      (error: unknown) => error,
    )

    // then
    expect(policyResult).toEqual({ enabled: true })
    expect(runFailure).toBeInstanceOf(AtomicError)
    expect(runFailure instanceof AtomicError && runFailure.code).toBe("broker_unavailable")
    expect(calls).toHaveLength(1)
  })
})
