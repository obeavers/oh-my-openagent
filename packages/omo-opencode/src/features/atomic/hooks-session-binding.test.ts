import { expect, test } from "bun:test"
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  AtomicError,
  createAtomicClient,
  createAtomicContextService,
  createAtomicOperations,
  type AtomicRecordingPort,
  type AtomicRecordingSession,
  type AtomicWorkspaceDescriptor,
} from "@oh-my-opencode/atomic-core"
import { OmoAtomicSettingsSchema } from "@oh-my-opencode/omo-config-core"
import { createOpencodeClient } from "@opencode-ai/sdk"
import { createOpenCodeAtomicHooks } from "./hooks"
import type { ActiveAtomicRuntime } from "./runtime"

const version = { major: 0, minor: 22, patch: 1, text: "0.22.1" }

function hostClient(directoryOf: (id: string) => string | undefined) {
  return createOpencodeClient({
    baseUrl: "http://opencode.invalid",
    fetch: async (request: Request) => {
      const id = new URL(request.url).pathname.split("/").pop() ?? ""
      const directory = directoryOf(id)
      if (directory === undefined) return new Response("{}", { status: 404 })
      return Response.json({ id, directory, projectID: "p", title: "", version: "1", time: { created: 1, updated: 1 } })
    },
  })
}

function sandboxDescriptor(root: string, sandbox: string, sessionId: string): AtomicWorkspaceDescriptor {
  return {
    schema_version: 1,
    provider: "atomic",
    workspace_id: `atomic-${"a".repeat(32)}`,
    repository_root: root,
    source_view: "dev",
    view: `atomic-${"a".repeat(32)}`,
    target_view: "dev",
    base_dir: sandbox,
    sandbox_dir: sandbox,
    relative_cwd: ".",
    owner: { host: { pid: 1 }, child: { kind: "host-session", socket: "socket", session_path: sessionId } },
    session_id: sessionId,
    executor: "opencode",
    work_item: "work",
    lease_seconds: 60,
    lifecycle_run_id: "00000000-0000-4000-8000-000000000001",
    lifecycle_ended: false,
    base_state: "A".repeat(52),
    phase: "running",
    operation_id: "00000000-0000-4000-8000-000000000002",
  }
}

test("#given a child session bound to a sandbox #when its turn stops #then the recorder and enrichment use the sandbox checkout", async () => {
  // given
  const root = await realpath(await mkdtemp(join(tmpdir(), "omo-atomic-sandbox-")))
  const sandbox = join(root, "sandbox")
  await mkdir(join(root, ".atomic"), { recursive: true })
  await mkdir(sandbox)
  const sessionId = "ses_sandbox_child"
  const recorded: AtomicRecordingSession[] = []
  const enrichedAt: string[] = []
  const port: AtomicRecordingPort = {
    record: async (session) => {
      recorded.push(session)
      return "queued"
    },
    flush: async () => ({
      pending: 0,
      blocked: false,
      started: true,
      ended: false,
      turnOpen: false,
      correlation: "complete",
      ackedVerbs: [],
    }),
    close: async () => {},
  }
  const base = createAtomicClient({
    executable: join(root, "atomic"),
    version,
    environment: {},
    spawn: async () => ({ kind: "exited", exitCode: 0, stdout: "", stderr: "" }),
  })
  const client = {
    ...base,
    queryEnrichSupported: async () => true,
    sessionShow: async (call: Parameters<typeof base.sessionShow>[0]) => {
      enrichedAt.push(call.cwd)
      throw new AtomicError("command_failed", { operation: "session show", sideEffectsPossible: false })
    },
  }
  const settings = OmoAtomicSettingsSchema.parse({ enabled: true, enrich: { enabled: true, debounce_ms: 100 } })
  const context = createAtomicContextService({ client, policy: settings.context, warn: () => undefined })
  const runtime: ActiveAtomicRuntime = {
    kind: "active",
    ready: {
      kind: "ready",
      client,
      executable: client.executable,
      version,
      compatibility: client.compatibility,
      repositoryRoot: root,
      currentView: "dev",
      identity: "present",
      capabilities: { mutations: true, recording: true },
      hookInstalledAgents: [],
    },
    settings,
    context,
    checkoutRoot: root,
    isSandbox: false,
    workspaceActive: true,
    teamIsolation: true,
    leaseSeconds: 60,
    mutationRefusal: undefined,
    displaceGit: false,
    scope: async (cwd) => ({
      cwd,
      repository: root,
      view: "dev",
      needsReindex: false,
      clean: true,
      workspace: sandboxDescriptor(root, sandbox, sessionId),
    }),
    workspaceService: async () => {
      throw new Error("The binding test does not stop the workspace")
    },
    recordingOwner: async () => "omo",
    backend: { mode: "direct", recording: port, close: async () => {} },
    sessionOperations: async (id) => createAtomicOperations({ client, context, sessionId: id }),
    saveIntent: async () => {},
    forgetSession: () => {},
  }
  const hooks = createOpenCodeAtomicHooks({
    recordingEnabled: true,
    contextEnabled: false,
    ctx: { directory: root, client: hostClient((id) => (id === sessionId ? sandbox : undefined)) },
    runtime,
  })

  try {
    // when
    await hooks.onPrompt(
      { sessionID: sessionId },
      {
        message: {
          id: "msg_sandbox",
          sessionID: sessionId,
          role: "user",
          time: { created: 1 },
          agent: "build",
          model: { modelID: "fake", providerID: "fake" },
        },
        parts: [{ type: "text", id: "prt_sandbox", sessionID: sessionId, messageID: "msg_sandbox", text: "edit" }],
      },
    )
    hooks.onEvent({
      type: "message.updated",
      properties: {
        info: {
          id: "assistant_sandbox",
          role: "assistant",
          sessionID: sessionId,
          parentID: "msg_sandbox",
          modelID: "fake",
          providerID: "fake",
          mode: "build",
          path: { cwd: sandbox, root: sandbox },
          time: { created: 1 },
          cost: 0,
          tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
        },
      },
    })
    hooks.onEvent({ type: "session.idle", properties: { sessionID: sessionId } })
    await hooks.dispose()

    // then
    expect(recorded.length).toBeGreaterThan(0)
    for (const session of recorded) {
      expect(session.checkout).toBe(sandbox)
      expect(session.lifecycleRunId).toBe("00000000-0000-4000-8000-000000000001")
    }
    expect(enrichedAt).toEqual([sandbox])
  } finally {
    await hooks.dispose()
    await rm(root, { recursive: true, force: true })
  }
})
