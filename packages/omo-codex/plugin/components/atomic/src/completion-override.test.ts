import { afterEach, describe, expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { AtomicBackend } from "../../../../../atomic-broker/src/index"
import {
  AtomicError,
  createAtomicClient,
  createAtomicContextService,
  openAtomicWorkspaceCompletion,
} from "../../../../../atomic-core/src/index"
import { workspaceRoots } from "../../../../../atomic-core/src/workspace-paths"
import { OmoAtomicSettingsSchema } from "../../../../../omo-config-core/src/index"
import { approveCodexCompletionOverride, parseCodexCompletionOverrideInput } from "./completion-override"
import type { CodexBackendInvocation } from "./runtime-probe"
import { withSession } from "./runtime-state"

const dirs: string[] = []
const prevCodexHome = process.env["CODEX_HOME"]

afterEach(async () => {
  if (prevCodexHome === undefined) delete process.env["CODEX_HOME"]
  else process.env["CODEX_HOME"] = prevCodexHome
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

function stubInvocation(repository: string): CodexBackendInvocation {
  const version = { major: 0, minor: 22, patch: 1, text: "0.22.1" }
  const client = createAtomicClient({
    executable: "atomic",
    version,
    environment: {},
    spawn: async () => ({ kind: "exited", exitCode: 1, stdout: "", stderr: "" }),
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
      repositoryRoot: repository,
      currentView: "dev",
      identity: "present",
      capabilities: { mutations: true, recording: true },
      hookInstalledAgents: [],
    },
    scope: async (cwd) => ({
      cwd,
      repository,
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
  return { get: async () => backend, close: async () => undefined }
}

describe("Codex Atomic completion-override", () => {
  test("#given an active session bound to a blocked intent #when approving with the matching revision #then the override is persisted and unblocks completion", async () => {
    // given
    const root = await realpath(await mkdtemp(join(tmpdir(), "omo-codex-override-")))
    dirs.push(root)
    const home = join(root, "home")
    const codexHome = join(root, "codex")
    const repo = join(root, "repo")
    await mkdir(home, { recursive: true })
    await mkdir(codexHome, { recursive: true })
    await mkdir(repo, { recursive: true })
    process.env["CODEX_HOME"] = codexHome

    const intent = "REPO::lead::42"
    const sessionId = "ses-override-1"
    const wsId = `atomic-${"c".repeat(32)}`
    const roots = await workspaceRoots({ home, repository: repo })
    await mkdir(roots.state, { recursive: true })
    await writeFile(
      join(roots.state, `${wsId}.json`),
      JSON.stringify({
        schema_version: 1,
        provider: "atomic",
        workspace_id: wsId,
        repository_root: repo,
        source_view: "dev",
        view: wsId,
        target_view: "dev",
        base_dir: join(roots.sandboxes, wsId),
        sandbox_dir: join(roots.sandboxes, wsId, "tree"),
        relative_cwd: ".",
        owner: { host: { pid: process.pid } },
        session_id: "child-1",
        executor: "codex",
        work_item: intent,
        lease_seconds: 600,
        lifecycle_ended: true,
        base_state: "A".repeat(52),
        phase: "retained",
        operation_id: randomUUID(),
      }),
    )
    await withSession(sessionId, async (store) => {
      await store.save({
        cwd: repo,
        repository: repo,
        recording: "omo",
        ended: false,
        intent,
        seen: [],
      })
    })
    const completion = await openAtomicWorkspaceCompletion({ home, repository: repo })
    const before = await completion.inspect(intent)
    expect(before.blockers).toHaveLength(1)
    expect(before.overridden).toBe(false)

    const policy = { authorized: true, settings: OmoAtomicSettingsSchema.parse({ enabled: true }), diagnostics: [] }

    // when
    const result = await approveCodexCompletionOverride({
      sessionId,
      intent,
      revision: before.revision,
      policy,
      backend: stubInvocation(repo),
      cwd: repo,
      home,
    })

    // then
    expect(result).toEqual({ approved: true, intent, revision: before.revision })
    const after = await completion.inspect(intent)
    expect(after.overridden).toBe(true)
  })

  test("#given a session bound to a different intent or ended #when approving #then ownership_mismatch is raised", async () => {
    // given
    const root = await realpath(await mkdtemp(join(tmpdir(), "omo-codex-override-refuse-")))
    dirs.push(root)
    const codexHome = join(root, "codex")
    const repo = join(root, "repo")
    await mkdir(codexHome, { recursive: true })
    await mkdir(repo, { recursive: true })
    process.env["CODEX_HOME"] = codexHome
    await withSession("ses-other", async (store) => {
      await store.save({
        cwd: repo,
        repository: repo,
        recording: "omo",
        ended: false,
        intent: "REPO::other::1",
        seen: [],
      })
    })
    const policy = { authorized: true, settings: OmoAtomicSettingsSchema.parse({ enabled: true }), diagnostics: [] }

    // when
    const error = await approveCodexCompletionOverride({
      sessionId: "ses-other",
      intent: "REPO::lead::99",
      revision: "a".repeat(64),
      policy,
      backend: stubInvocation(repo),
      cwd: repo,
      home: root,
    }).then(
      () => undefined,
      (reason: unknown) => reason,
    )

    // then
    expect(error).toBeInstanceOf(AtomicError)
    expect(error instanceof AtomicError && error.code).toBe("ownership_mismatch")
    expect(() => parseCodexCompletionOverrideInput({ intent: "x", revision: "not-hex" })).toThrow(AtomicError)
  })
})
