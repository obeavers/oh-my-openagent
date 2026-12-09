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
  test("#given Codex workspaces across teams and runs #when workspace list executes #then only workspaces owned by the requesting team and filters are returned", async () => {
    // given
    const { team, teamDir } = setupUserConfig({
      enabled: true,
      isolation: { enabled: true, teams: true },
    })
    const home = process.env["HOME"] ?? ""
    const repo = realpathSync(mkdtempSync(join(tmpdir(), "omo-atomic-ws-list-repo-")))
    roots.push(repo)
    const repoDigest = createHash("sha256").update(repo).digest("hex")
    const stateDir = join(home, ".omo", "atomic", "state", repoDigest)
    mkdirSync(stateDir, { recursive: true })
    const makeDesc = (
      idChar: string,
      opts: { teamId: string; member: string; runId?: string; executor?: "codex" | "opencode" },
    ): AtomicWorkspaceDescriptor => {
      const wsId = `atomic-${idChar.repeat(32)}`
      const sandboxBase = join(home, ".omo", "atomic", "wt", repoDigest, wsId)
      return {
        schema_version: 1,
        provider: "atomic",
        workspace_id: wsId,
        repository_root: repo,
        source_view: "dev",
        view: wsId,
        target_view: "dev",
        base_dir: sandboxBase,
        sandbox_dir: join(sandboxBase, "tree"),
        relative_cwd: ".",
        owner: { host: { pid: process.pid } },
        session_id: workspaceOwnerSession({ team: opts.teamId, member: opts.member }, randomUUID()),
        executor: opts.executor ?? "codex",
        work_item: "REPO::lead::1",
        lease_seconds: 600,
        lifecycle_ended: true,
        base_state: "A".repeat(52),
        ...(opts.runId ? { run_id: opts.runId } : {}),
        phase: "stopped",
        operation_id: randomUUID(),
      }
    }
    const ownedA = makeDesc("1", { teamId: team, member: "A", runId: team })
    const ownedB = makeDesc("2", { teamId: team, member: "B", runId: "other-run" })
    const otherTeam = makeDesc("3", { teamId: randomUUID(), member: "A", runId: "foreign" })
    const otherExecutor = makeDesc("4", { teamId: team, member: "A", runId: team, executor: "opencode" })
    for (const d of [ownedA, ownedB, otherTeam, otherExecutor]) {
      writeFileSync(join(stateDir, `${d.workspace_id}.json`), JSON.stringify(d))
    }

    const version = { major: 0, minor: 23, patch: 0, text: "0.23.0" }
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
      close: async () => undefined,
    }
    const invocation: CodexBackendInvocation = { get: async () => backend, close: async () => undefined }

    // when
    const allOwned = (await runWorkspace({ operation: "list", team, teamDir }, async () => undefined, invocation)) as {
      workspaces: AtomicWorkspaceDescriptor[]
    }
    const filteredMember = (await runWorkspace(
      { operation: "list", team, teamDir, member: "A" },
      async () => undefined,
      invocation,
    )) as { workspaces: AtomicWorkspaceDescriptor[] }
    const filteredRun = (await runWorkspace(
      { operation: "list", team, teamDir, run_id: "other-run" },
      async () => undefined,
      invocation,
    )) as { workspaces: AtomicWorkspaceDescriptor[] }

    // then
    expect(allOwned.workspaces.map((w) => w.workspace_id).sort()).toEqual([ownedA.workspace_id, ownedB.workspace_id])
    expect(filteredMember.workspaces.map((w) => w.workspace_id)).toEqual([ownedA.workspace_id])
    expect(filteredRun.workspaces.map((w) => w.workspace_id)).toEqual([ownedB.workspace_id])
  })

  test("#given a Codex run workspace not awaiting remediation #when workspace remediate executes #then it refuses with invalid_input", async () => {
    // given
    const { team, teamDir } = setupUserConfig({
      enabled: true,
      isolation: { enabled: true, teams: true },
    })
    const home = process.env["HOME"] ?? ""
    const repo = realpathSync(mkdtempSync(join(tmpdir(), "omo-atomic-ws-remediate-repo-")))
    roots.push(repo)
    const repoDigest = createHash("sha256").update(repo).digest("hex")
    const stateDir = join(home, ".omo", "atomic", "state", repoDigest)
    const wsId = `atomic-${"f".repeat(32)}`
    const sandboxBase = join(home, ".omo", "atomic", "wt", repoDigest, wsId)
    mkdirSync(stateDir, { recursive: true })
    mkdirSync(join(sandboxBase, "tree"), { recursive: true })
    const descriptor: AtomicWorkspaceDescriptor = {
      schema_version: 1,
      provider: "atomic",
      workspace_id: wsId,
      repository_root: repo,
      source_view: `omo-run-${team}`,
      view: wsId,
      target_view: `omo-run-${team}`,
      base_dir: sandboxBase,
      sandbox_dir: join(sandboxBase, "tree"),
      relative_cwd: ".",
      owner: { host: { pid: process.pid } },
      session_id: workspaceOwnerSession({ team, member: "A" }, randomUUID()),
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
    const version = { major: 0, minor: 23, patch: 0, text: "0.23.0" }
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
      inspectRunChild: async () => ({ item: { phase: "queued" } }),
      close: async () => undefined,
    }
    const invocation: CodexBackendInvocation = { get: async () => backend, close: async () => undefined }

    // when
    const failure = await runWorkspace(
      { operation: "remediate", team, member: "A", teamDir, workspace_id: wsId },
      async () => undefined,
      invocation,
    ).then(
      () => undefined,
      (error: unknown) => error,
    )

    // then
    expect(failure).toBeInstanceOf(AtomicError)
    expect(failure instanceof AtomicError && failure.code).toBe("invalid_input")
    expect(failure instanceof AtomicError && failure.message).toContain("awaiting remediation")
  })

  test("#given isolation.intent_policy require_started vs auto_kickoff #when workspace run omits intent #then require_started refuses before backend while auto_kickoff reaches backend", async () => {
    // given
    const reqSetup = setupUserConfig({
      enabled: true,
      isolation: { enabled: true, teams: true, intent_policy: "require_started" },
    })
    const reqStub = stubInvocation()

    // when
    const reqFailure = await runWorkspace(
      {
        operation: "run",
        team: reqSetup.team,
        member: "A",
        teamDir: reqSetup.teamDir,
        prompt: "Execute slice",
        transport: "codex_app",
      },
      async () => undefined,
      reqStub.invocation,
    ).then(
      () => undefined,
      (error: unknown) => error,
    )

    const autoSetup = setupUserConfig({
      enabled: true,
      isolation: { enabled: true, teams: true, intent_policy: "auto_kickoff" },
    })
    const autoStub = stubInvocation()
    const autoFailure = await runWorkspace(
      {
        operation: "run",
        team: autoSetup.team,
        member: "A",
        teamDir: autoSetup.teamDir,
        prompt: "Execute slice",
        transport: "codex_app",
      },
      async () => undefined,
      autoStub.invocation,
    ).then(
      () => undefined,
      (error: unknown) => error,
    )

    // then
    expect(reqFailure).toBeInstanceOf(AtomicError)
    expect(reqFailure instanceof AtomicError && reqFailure.code).toBe("invalid_input")
    expect(reqStub.calls).toEqual([])
    expect(autoFailure).toBeInstanceOf(AtomicError)
    expect(autoFailure instanceof AtomicError && autoFailure.code).toBe("broker_unavailable")
    expect(autoStub.calls).toHaveLength(1)
  })
  test("#given isolation.audit enabled with critical findings #when workspace finish_run executes #then audit_blocked and auditSummary are surfaced cleanly", async () => {
    // given
    const { team, teamDir } = setupUserConfig({
      enabled: true,
      isolation: {
        enabled: true,
        teams: true,
        audit: { enabled: true, block_on: "critical" },
      },
    })
    const home = process.env["HOME"] ?? ""
    const repo = realpathSync(mkdtempSync(join(tmpdir(), "omo-atomic-ws-audit-repo-")))
    roots.push(repo)
    const repoDigest = createHash("sha256").update(repo).digest("hex")
    const stateDir = join(home, ".omo", "atomic", "state", repoDigest)
    const runView = `omo-run-${team}`
    const runDir = join(home, ".omo", "atomic", "wt", repoDigest, runView)
    const runTree = join(runDir, "tree")
    const wsId = `atomic-${"d".repeat(32)}`
    const wsBase = join(home, ".omo", "atomic", "wt", repoDigest, wsId)
    mkdirSync(stateDir, { recursive: true })
    mkdirSync(runTree, { recursive: true })
    mkdirSync(join(wsBase, "tree"), { recursive: true })

    const leadState = "A".repeat(52)
    const runState = "R".repeat(52)
    const baseHash = "B".repeat(52)
    const childHash = "C".repeat(52)
    const descriptor: AtomicWorkspaceDescriptor = {
      schema_version: 1,
      provider: "atomic",
      workspace_id: wsId,
      repository_root: repo,
      source_view: runView,
      view: wsId,
      target_view: runView,
      base_dir: wsBase,
      sandbox_dir: join(wsBase, "tree"),
      relative_cwd: ".",
      owner: { host: { pid: process.pid } },
      session_id: workspaceOwnerSession({ team, member: "A" }, randomUUID()),
      executor: "codex",
      work_item: "REPO::lead::1",
      lease_seconds: 600,
      lifecycle_ended: true,
      lifecycle_receipt: {
        sessions: [],
        change_hashes: [childHash],
        views: [wsId],
      },
      base_state: leadState,
      run_id: team,
      phase: "integrated",
      stopped_source: { state: runState, hashes: [childHash, baseHash], files: [] },
      integrated_generation: runState,
      operation_id: randomUUID(),
    }
    writeFileSync(join(stateDir, `${wsId}.json`), JSON.stringify(descriptor))
    writeFileSync(
      join(runDir, "run.json"),
      JSON.stringify({
        id: team,
        owner: `codex-team-run:${team}`,
        intent: "REPO::lead::1",
        lead: "dev",
        state: runState,
        fork: leadState,
        promotion: "manual",
        hashes: [childHash, baseHash],
        history: [],
        files: [],
      }),
    )
    writeFileSync(join(runTree, ".atomic-sandbox"), JSON.stringify({ canonical: repo, view: runView }))

    const version = { major: 0, minor: 23, patch: 0, text: "0.23.0" }
    const client = createAtomicClient({
      executable: `atomic-audit-${randomUUID()}`,
      version,
      environment: {},
      spawn: async (request) => {
        const [verb, sub] = request.args
        if (verb === "status") {
          return {
            kind: "exited",
            exitCode: 0,
            stdout: JSON.stringify({
              schema_version: 1,
              repository_root: request.cwd === runTree ? runTree : repo,
              view: request.cwd === runTree ? runView : "dev",
              state: request.cwd === runTree ? runState : leadState,
              clean: true,
              needs_reindex: false,
              stale_index_count: 0,
              entries: [],
            }),
            stderr: "",
          }
        }
        if (verb === "conflicts") {
          return { kind: "exited", exitCode: 0, stdout: "", stderr: "" }
        }
        if (verb === "view" && sub === "list") {
          return {
            kind: "exited",
            exitCode: 0,
            stdout: JSON.stringify({
              schema_version: 1,
              source: "local",
              repository_root: repo,
              remote: null,
              current_view: "dev",
              views: [
                {
                  name: "dev",
                  current: true,
                  scope: "canonical",
                  parent: null,
                  change_count: 1,
                  own_change_count: 1,
                  inherited_change_count: 0,
                  state: leadState,
                  set_id: null,
                },
                {
                  name: runView,
                  current: false,
                  scope: "draft",
                  parent: "dev",
                  change_count: 2,
                  own_change_count: 1,
                  inherited_change_count: 1,
                  state: runState,
                  set_id: null,
                },
              ],
            }),
            stderr: "",
          }
        }
        if (verb === "log") {
          const isRunView = request.args.some((arg) => arg === `--view=${runView}` || arg === runView)
          const entries = isRunView
            ? [
                {
                  sequence: 2,
                  hash: childHash,
                  state: runState,
                  message: "child",
                  authors: [],
                  timestamp: "2026-08-24T00:00:00Z",
                  is_tagged: false,
                },
                {
                  sequence: 1,
                  hash: baseHash,
                  state: leadState,
                  message: "base",
                  authors: [],
                  timestamp: "2026-08-24T00:00:00Z",
                  is_tagged: false,
                },
              ]
            : [
                {
                  sequence: 1,
                  hash: baseHash,
                  state: leadState,
                  message: "base",
                  authors: [],
                  timestamp: "2026-08-24T00:00:00Z",
                  is_tagged: false,
                },
              ]
          return { kind: "exited", exitCode: 0, stdout: JSON.stringify(entries), stderr: "" }
        }
        if (verb === "triage" && sub === "review") {
          return {
            kind: "exited",
            exitCode: 0,
            stdout: JSON.stringify({
              reference: "urn:atomic:triage:test",
              verdict: "ready",
              inputs: {
                feature: runView,
                target: "dev",
                view_merkle: runState,
                candidate_changes: [childHash],
                closure_additions: [],
                intent_substance_hashes: {},
              },
              summary: {
                changes: 1,
                files: 1,
                criteria_met: 1,
                criteria_unmet: 0,
                findings_block: 0,
                findings_warn: 0,
                findings_info: 0,
              },
              intents: [],
              changes: [
                {
                  id: childHash,
                  message: "child",
                  modifies: [],
                  coverage: "covered",
                  files: [],
                  diff: [],
                  review_command: `atomic change ${childHash} --show-hunks`,
                  provenance: null,
                },
              ],
              findings: [],
              walkthrough: [],
            }),
            stderr: "",
          }
        }
        if (request.args.includes("--help")) {
          const path = request.args.slice(0, request.args.indexOf("--help")).join(" ")
          return {
            kind: "exited",
            exitCode: 0,
            stdout: [
              `usage: atomic ${path} <CHANGES>...`,
              "  --to-view <VIEW>",
              "  --deps=false",
              "  --short",
              "  --json",
              "  --from <FROM>",
              "  --to <TO>",
              "  --risk-profile <PROFILE>",
              "  --publication",
            ].join("\n"),
            stderr: "",
          }
        }
        if (verb === "query" && sub === "validate") {
          return {
            kind: "exited",
            exitCode: 0,
            stdout: JSON.stringify({
              engine: "purrdf",
              engine_version: "0.23.0",
              profile: "publication",
              profile_identity: "publication@1",
              snapshot_identity: runState,
              scope: "snapshot",
              conforms: true,
              target_coverage: [],
              results: [],
              diagnostics: [],
              report_ntriples: "",
            }),
            stderr: "",
          }
        }
        if (verb === "review") {
          return {
            kind: "exited",
            exitCode: 0,
            stdout: JSON.stringify({
              schema_version: 3,
              purpose: "local_view_snapshot_review",
              independent_approval: false,
              selection: { kind: "view", value: runView },
              changes: [],
              view_snapshot: {
                analysis: {
                  findings: [
                    {
                      severity: "critical",
                      summary: "Critical security flaw",
                      requirement_or_rule: { id: "security.exec" },
                    },
                  ],
                },
              },
            }),
            stderr: "",
          }
        }
        return { kind: "exited", exitCode: 4, stdout: "", stderr: `unexpected: ${request.args.join(" ")}` }
      },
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
        state: leadState,
        clean: true,
        needsReindex: false,
      }),
      context: () => context,
      health: async () => ({
        healthy: true,
        broker: "ok",
        journal: { queued: 0, inFlight: 0, parked: 0, abandoned: 0, refused: 0 },
      }),
      close: async () => undefined,
    }
    const invocation: CodexBackendInvocation = { get: async () => backend, close: async () => undefined }

    // when
    const result = await runWorkspace(
      { operation: "finish_run", team, teamDir, workspaces: [wsId] },
      async () => undefined,
      invocation,
    )

    // then
    expect(result).toMatchObject({
      status: "review_required",
      reason: "audit_blocked",
      auditSummary: {
        blocked: true,
        blockOn: "critical",
        totalFindings: 1,
        counts: { critical: 1 },
      },
    })
  })
})
