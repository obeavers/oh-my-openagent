import { afterEach, describe, expect, test } from "bun:test"
import { createHash, randomUUID } from "node:crypto"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { AtomicBackend } from "../../../../../atomic-broker/src/index"
import {
  AtomicError,
  createAtomicClient,
  createAtomicContextService,
  type AtomicWorkspaceDescriptor,
} from "../../../../../atomic-core/src/index"
import type { CodexBackendInvocation } from "./runtime-probe"
import { runWorkspace } from "./workspace-operation"
import { workspaceOwnerSession } from "./workspace-owner"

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

  test("#given a stopped Codex team workspace bound to a run_id #when promote executes #then it routes through backend.integrateRunChild merge queue", async () => {
    // given
    const { team, teamDir } = setupUserConfig({
      enabled: true,
      isolation: { enabled: true, teams: true },
    })
    const home = process.env["HOME"] ?? ""
    const repo = realpathSync(mkdtempSync(join(tmpdir(), "omo-atomic-ws-promote-repo-")))
    roots.push(repo)
    const repoDigest = createHash("sha256").update(repo).digest("hex")
    const stateDir = join(home, ".omo", "atomic", "state", repoDigest)
    const wsId = `atomic-${"e".repeat(32)}`
    const sandboxBase = join(home, ".omo", "atomic", "wt", repoDigest, wsId)
    const sandboxDir = join(sandboxBase, "tree")
    mkdirSync(stateDir, { recursive: true })
    mkdirSync(sandboxDir, { recursive: true })
    const nonce = randomUUID()
    const descriptor: AtomicWorkspaceDescriptor = {
      schema_version: 1,
      provider: "atomic",
      workspace_id: wsId,
      repository_root: repo,
      source_view: `omo-run-${team}`,
      view: wsId,
      target_view: `omo-run-${team}`,
      base_dir: sandboxBase,
      sandbox_dir: sandboxDir,
      relative_cwd: ".",
      owner: { host: { pid: process.pid } },
      session_id: workspaceOwnerSession({ team, member: "A" }, nonce),
      executor: "codex",
      work_item: "REPO::lead::1",
      lease_seconds: 600,
      lifecycle_ended: true,
      base_state: "A".repeat(52),
      run_id: team,
      phase: "stopped",
      operation_id: randomUUID(),
    }
    writeFileSync(join(stateDir, `${wsId}.json`), JSON.stringify(descriptor))
    const queued: string[] = []
    const integratedDescriptor: AtomicWorkspaceDescriptor = { ...descriptor, phase: "integrated" }
    const version = { major: 0, minor: 22, patch: 1, text: "0.22.1" }
    const client = createAtomicClient({
      executable: "atomic",
      version,
      environment: {},
      spawn: async () => ({ kind: "exited", exitCode: 0, stdout: "", stderr: "" }),
    })
    const context = createAtomicContextService({
      client,
      policy: { enabled: false, limit: 5, budget_chars: 8000, timeout_ms: 1000, cache_ttl_ms: 0 },
      warn: () => undefined,
    })
    const backend: AtomicBackend = {
      mode: "broker",
      probe: {
        kind: "ready",
        client,
        executable: "atomic",
        version,
        compatibility: client.compatibility,
        repositoryRoot: repo,
        currentView: "dev",
        identity: "present",
        capabilities: { mutations: true, recording: true },
        hookInstalledAgents: [],
      },
      scope: async (cwd) => ({
        cwd,
        repository: repo,
        view: "dev",
        state: "A".repeat(52),
        clean: true,
        needsReindex: false,
      }),
      context: () => context,
      health: async () => ({
        healthy: true,
        broker: "ok",
        journal: { queued: 0, inFlight: 0, parked: 0, abandoned: 0, refused: 0 },
      }),
      integrateRunChild: async (id) => {
        queued.push(id)
        return integratedDescriptor
      },
      close: async () => undefined,
    }
    const invocation: CodexBackendInvocation = {
      get: async () => backend,
      close: async () => undefined,
    }

    // when
    const result = await runWorkspace(
      { operation: "promote", team, member: "A", teamDir, descriptor },
      async () => undefined,
      invocation,
    )

    // then
    expect(queued).toEqual([wsId])
    expect(result).toEqual({ kind: "integrated", descriptor: integratedDescriptor })
  })
})
