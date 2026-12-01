import { afterEach, describe, expect, test } from "bun:test"
import { createHash, randomUUID } from "node:crypto"
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createReplaySpawn, exited, readFixture } from "../../../../../atomic-core/src/__fixtures__/replay-spawn"
import type { AtomicBackend } from "../../../../../atomic-broker/src/index"
import { createAtomicClient, createAtomicContextService } from "../../../../../atomic-core/src/index"
import { OmoAtomicSettingsSchema } from "../../../../../omo-config-core/src/index"
import { OWNER_FILE, writeOwnerMarker } from "@oh-my-opencode/isolation-core/owner"
import { createLaunchReceipt } from "./managed-recording"
import { executeAtomicTool, runAtomicHook } from "./runtime"
import type { CodexBackendInvocation } from "./runtime-probe"

const version = { major: 0, minor: 22, patch: 1, text: "0.22.1" }
const roots: string[] = []
const previousCodexHome = process.env["CODEX_HOME"]

afterEach(async () => {
  if (previousCodexHome === undefined) delete process.env["CODEX_HOME"]
  else process.env["CODEX_HOME"] = previousCodexHome
  for (const dir of roots.splice(0)) await rm(dir, { recursive: true, force: true })
})

async function makeTempDir(prefix: string) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)))
  roots.push(dir)
  return dir
}

function sha256(value: string) {
  return createHash("sha256").update(value).digest("hex")
}

function makeInvocation(options: {
  readonly repository: string
  readonly view: string
  readonly mode: "broker" | "direct"
  readonly hasRecordingPort?: boolean
  readonly recordingCapability?: boolean
  readonly identity?: "present" | "missing"
  readonly hookInstalledAgents?: readonly string[]
  readonly client: ReturnType<typeof createAtomicClient>
}): CodexBackendInvocation {
  const context = createAtomicContextService({
    client: options.client,
    policy: { enabled: false, limit: 5, budget_chars: 8000, timeout_ms: 1000, cache_ttl_ms: 0 },
    warn: () => {},
  })
  const backend: AtomicBackend = {
    mode: options.mode,
    probe: {
      kind: "ready",
      client: options.client,
      executable: options.client.executable,
      version,
      compatibility: options.client.compatibility,
      repositoryRoot: options.repository,
      currentView: options.view,
      identity: options.identity ?? "present",
      capabilities: { mutations: true, recording: options.recordingCapability ?? true },
      hookInstalledAgents: options.hookInstalledAgents ?? [],
    },
    recording:
      options.mode === "broker" && (options.hasRecordingPort ?? true)
        ? {
            record: async () => "queued",
            flush: async () => ({
              started: false,
              ended: false,
              turnOpen: false,
              correlation: "complete" as const,
              pending: 0,
              blocked: false,
              failure: undefined,
              ackedVerbs: [],
              lastStoppedTurnId: undefined,
            }),
            close: async () => undefined,
          }
        : undefined,
    scope: async (cwd) => ({
      cwd,
      repository: options.repository,
      view: options.view,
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
  return {
    get: async () => backend,
    close: async () => undefined,
  }
}

function makeOpClient(repository: string, view: string) {
  let mutated = false
  const replay = createReplaySpawn((request) => {
    const [verb, sub] = request.args
    if (verb === "status") {
      const parsed = JSON.parse(readFixture("status-json.txt"))
      return exited(JSON.stringify({ ...parsed, repository_root: repository, view, clean: true, entries: [] }))
    }
    if (verb === "session") {
      return exited("", 1, "\u2717 atomic:NOT_FOUND: session not found\n")
    }
    if (verb !== "op") return exited("", 4, "unexpected command")
    if (sub === "log") return exited(readFixture(mutated ? "op-log-after-undo-json.txt" : "op-log-json.txt"))
    if (sub === "show") return exited(readFixture("op-show-json.txt"))
    mutated = true
    return exited(readFixture(sub === "undo" ? "op-undo-json.txt" : "op-restore-json.txt"))
  })
  return createAtomicClient({
    executable: "atomic",
    environment: {},
    version,
    spawn: replay.spawn,
  })
}

async function createVerifiedSandbox(input: {
  readonly home: string
  readonly canonical: string
  readonly workspaceId: string
  readonly sessionId: string
  readonly nonce: string
}) {
  const repoDigest = sha256(input.canonical)
  const sandboxBase = join(input.home, ".omo", "atomic", "wt", repoDigest, input.workspaceId)
  const sandboxTree = join(sandboxBase, "tree")
  const stateDir = join(input.home, ".omo", "atomic", "state", repoDigest)
  await mkdir(sandboxTree, { recursive: true, mode: 0o700 })
  await mkdir(stateDir, { recursive: true, mode: 0o700 })
  const owner = {
    host: { pid: process.pid },
    child: { kind: "process" as const, pid: process.pid },
  }
  await writeOwnerMarker(sandboxBase, input.workspaceId, owner)
  const ownerMarkerText = await Bun.file(join(sandboxBase, OWNER_FILE)).text()
  const ownerMarkerHash = sha256(ownerMarkerText)
  await writeFile(
    join(sandboxTree, ".atomic-sandbox"),
    JSON.stringify({ canonical: input.canonical, view: input.workspaceId }),
  )
  const descriptor = {
    schema_version: 1,
    provider: "atomic",
    workspace_id: input.workspaceId,
    repository_root: input.canonical,
    source_view: "main",
    view: input.workspaceId,
    target_view: "main",
    base_dir: sandboxBase,
    sandbox_dir: sandboxTree,
    relative_cwd: ".",
    owner,
    owner_marker_hash: ownerMarkerHash,
    session_id: `codex-team:${randomUUID()}:${sha256("worker")}:${input.nonce}`,
    executor: "codex",
    work_item: "intent-1",
    lease_seconds: 600,
    lifecycle_run_id: randomUUID(),
    lifecycle_ended: false,
    base_state: "A".repeat(52),
    phase: "running",
    operation_id: randomUUID(),
  }
  await writeFile(join(stateDir, `${input.workspaceId}.json`), JSON.stringify(descriptor))
  await createLaunchReceipt({
    team: randomUUID(),
    member: "worker",
    workspace: input.workspaceId,
    nonce: input.nonce,
    cwd: sandboxTree,
    repository: input.canonical,
    session: input.sessionId,
  })
  return { sandboxTree }
}

describe("Codex Atomic runtime", () => {
  test("#given Codex recording runtime states #when UserPromptSubmit runs #then pointer accurately distinguishes direct mode, missing identity, unsupported recording, external, and active omo", async () => {
    // given
    const sandbox = await makeTempDir("omo-codex-runtime-recording-")
    const codexHome = join(sandbox, "codex-home")
    const repo = join(sandbox, "repo")
    await mkdir(codexHome, { recursive: true })
    await mkdir(repo, { recursive: true })
    process.env["CODEX_HOME"] = codexHome
    const client = makeOpClient(repo, "main")

    const runCase = async (
      name: string,
      owner: "omo" | "external",
      overrides: Partial<Parameters<typeof makeInvocation>[0]> = {},
    ) => {
      const policy = {
        authorized: true,
        settings: OmoAtomicSettingsSchema.parse({ enabled: true, recording: { enabled: true, owner } }),
        diagnostics: [],
      }
      const invocation = makeInvocation({ repository: repo, view: "main", mode: "broker", client, ...overrides })
      const output = await runAtomicHook(
        {
          session_id: `ses-${name}`,
          cwd: repo,
          hook_event_name: "UserPromptSubmit",
          turn_id: "turn-1",
          prompt: "check status",
        },
        policy,
        invocation,
      )
      return JSON.parse(output).hookSpecificOutput.additionalContext as string
    }

    // when
    const directText = await runCase("direct", "omo", { mode: "direct" })
    const missingIdentityText = await runCase("missing-id", "omo", { identity: "missing" })
    const noCapText = await runCase("no-cap", "omo", { recordingCapability: false })
    const externalText = await runCase("external", "external", { mode: "direct", identity: "missing" })
    const activeText = await runCase("active", "omo", { mode: "broker", identity: "present" })

    // then
    expect(directText).toContain("OmO recording is unavailable")
    expect(directText).not.toContain("OmO records this Codex thread")
    expect(missingIdentityText).toContain("OmO recording is unavailable")
    expect(missingIdentityText).not.toContain("OmO records this Codex thread")
    expect(noCapText).toContain("OmO recording is unavailable")
    expect(externalText).toContain("recording.owner=external")
    expect(externalText).not.toContain("recording_owner_unknown")
    if (process.platform === "win32") {
      expect(activeText).toContain("OmO recording is unavailable")
    } else {
      expect(activeText).toContain("OmO records this Codex thread via the Atomic broker.")
    }
  })

  test("#given a verified Codex managed sandbox #when executeAtomicTool runs atomic_op undo from a subdirectory #then ownedSandbox is true and undo succeeds", async () => {
    // given
    const root = await makeTempDir("omo-codex-owned-sandbox-")
    const home = join(root, "home")
    const codexHome = join(root, "codex-home")
    const canonical = join(root, "canonical")
    await mkdir(home, { recursive: true })
    await mkdir(codexHome, { recursive: true })
    await mkdir(canonical, { recursive: true })
    process.env["CODEX_HOME"] = codexHome
    const workspaceId = `atomic-${"a".repeat(32)}`
    const sessionId = "ses-managed-sandbox"
    const nonce = randomUUID()
    const { sandboxTree } = await createVerifiedSandbox({ home, canonical, workspaceId, sessionId, nonce })
    const nestedDir = join(sandboxTree, "src")
    await mkdir(nestedDir, { recursive: true })
    const policy = {
      authorized: true,
      settings: OmoAtomicSettingsSchema.parse({ enabled: true }),
      diagnostics: [],
    }
    const client = makeOpClient(sandboxTree, workspaceId)
    const invocation = makeInvocation({ repository: sandboxTree, view: workspaceId, mode: "broker", client })
    await runAtomicHook(
      { session_id: sessionId, cwd: sandboxTree, hook_event_name: "SessionStart" },
      policy,
      invocation,
      false,
      async () => "skipped",
    )

    // when
    const result = await executeAtomicTool({
      sessionId,
      backend: invocation,
      tool: "atomic_op",
      args: { operation: "undo" },
      mutation: true,
      policy,
      cwd: nestedDir,
      home,
      nonce,
    })

    // then
    expect(result).toMatchObject({ kind: "undone" })
  })

  test("#given a managed sandbox without a matching launch nonce #when executeAtomicTool runs atomic_op undo #then ownedSandbox is false and foreign head is refused", async () => {
    // given
    const root = await makeTempDir("omo-codex-unowned-sandbox-")
    const home = join(root, "home")
    const codexHome = join(root, "codex-home")
    const canonical = join(root, "canonical")
    await mkdir(home, { recursive: true })
    await mkdir(codexHome, { recursive: true })
    await mkdir(canonical, { recursive: true })
    process.env["CODEX_HOME"] = codexHome
    const workspaceId = `atomic-${"b".repeat(32)}`
    const sessionId = "ses-unowned-sandbox"
    const nonce = randomUUID()
    const { sandboxTree } = await createVerifiedSandbox({ home, canonical, workspaceId, sessionId, nonce })
    const policy = {
      authorized: true,
      settings: OmoAtomicSettingsSchema.parse({ enabled: true }),
      diagnostics: [],
    }
    const client = makeOpClient(sandboxTree, workspaceId)
    const invocation = makeInvocation({ repository: sandboxTree, view: workspaceId, mode: "broker", client })
    await runAtomicHook(
      { session_id: sessionId, cwd: sandboxTree, hook_event_name: "SessionStart" },
      policy,
      invocation,
      false,
      async () => "skipped",
    )

    // when
    const result = await executeAtomicTool({
      sessionId,
      backend: invocation,
      tool: "atomic_op",
      args: { operation: "undo" },
      mutation: true,
      policy,
      cwd: sandboxTree,
      home,
      nonce: randomUUID(),
    })

    // then
    expect(result).toMatchObject({ kind: "refused", reason: "no_session_op" })
  })

  test("#given SessionStart hook #when Atomic is ready #then bounded sweep is scheduled once and skipped on compact restart", async () => {
    // given
    const root = await makeTempDir("omo-codex-session-sweep-hook-")
    const codexHome = join(root, "codex-home")
    const repo = join(root, "repo")
    await mkdir(codexHome, { recursive: true })
    await mkdir(repo, { recursive: true })
    process.env["CODEX_HOME"] = codexHome
    const policy = {
      authorized: true,
      settings: OmoAtomicSettingsSchema.parse({ enabled: true }),
      diagnostics: [],
    }
    const client = makeOpClient(repo, "main")
    const invocation = makeInvocation({ repository: repo, view: "main", mode: "broker", client })
    const sweptRepos: string[] = []

    // when
    await runAtomicHook(
      { session_id: "ses-sweep-1", cwd: repo, hook_event_name: "SessionStart" },
      policy,
      invocation,
      false,
      async ({ probe }) => {
        sweptRepos.push(probe.repositoryRoot)
        return "swept"
      },
    )
    await runAtomicHook(
      { session_id: "ses-sweep-1", cwd: repo, hook_event_name: "SessionStart", source: "compact" },
      policy,
      invocation,
      false,
      async ({ probe }) => {
        sweptRepos.push(probe.repositoryRoot)
        return "swept"
      },
    )

    // then
    expect(sweptRepos).toEqual([repo])
  })
})
