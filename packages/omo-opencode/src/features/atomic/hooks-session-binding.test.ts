import { expect, test } from "bun:test"
import { mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  AtomicError,
  createAtomicClient,
  createAtomicContextService,
  createAtomicOperations,
  createLocalRecordingPort,
  type AtomicRecordingEvent,
  type AtomicRecordingPort,
  type AtomicRecordingSession,
  type AtomicWorkspaceDescriptor,
} from "@oh-my-opencode/atomic-core"
import { OmoAtomicSettingsSchema } from "@oh-my-opencode/omo-config-core"
import { createOpencodeClient } from "@opencode-ai/sdk"
import { createOpenCodeAtomicHooks } from "./hooks"
import { sameDirectory, settleOpenCodeParent, type ActiveAtomicRuntime } from "./runtime"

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

function waitFor<T>(promise: Promise<T>, what: string, ms = 2000) {
  return Promise.race([
    promise,
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error(`waited ${ms}ms for ${what}, never fired`)), ms),
    ),
  ])
}

async function parentRecorder() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "omo-atomic-settle-")))
  const repository = join(root, "repo")
  const link = join(root, "link")
  await mkdir(join(repository, ".atomic"), { recursive: true })
  await symlink(repository, link)
  const client = createAtomicClient({
    executable: join(root, "atomic"),
    version,
    environment: {},
    spawn: async () => ({ kind: "exited", exitCode: 0, stdout: "", stderr: "" }),
  })
  const local = createLocalRecordingPort({
    client,
    repository,
    acquireLock: async () => () => {},
    invalidateContext: () => {},
    warn: () => {},
  })
  let prompted: (event: AtomicRecordingEvent) => void = () => {}
  const userPrompt = new Promise<AtomicRecordingEvent>((resolve) => {
    prompted = resolve
  })
  const port = {
    ...local,
    record: (session: AtomicRecordingSession, event: AtomicRecordingEvent, eventId?: string) => {
      const admission = local.record(session, event, eventId)
      if (event.verb === "user-prompt") void admission.then(() => prompted(event))
      return admission
    },
  }
  const settings = OmoAtomicSettingsSchema.parse({ enabled: true })
  const context = createAtomicContextService({ client, policy: settings.context, warn: () => undefined })
  const hooks = createOpenCodeAtomicHooks({
    recordingEnabled: true,
    contextEnabled: false,
    ctx: { directory: link, client: hostClient(() => undefined) },
    runtime: {
      kind: "active",
      ready: {
        kind: "ready",
        client,
        executable: client.executable,
        version,
        compatibility: client.compatibility,
        repositoryRoot: repository,
        currentView: "dev",
        identity: "present",
        capabilities: { mutations: true, recording: true },
        hookInstalledAgents: [],
      },
      settings,
      context,
      checkoutRoot: repository,
      isSandbox: false,
      workspaceActive: true,
      teamIsolation: true,
      leaseSeconds: 60,
      mutationRefusal: undefined,
      displaceGit: false,
      scope: async (cwd) => ({ cwd, repository, view: "dev", needsReindex: false, clean: false }),
      workspaceService: async () => {
        throw new Error("The parent settle test does not allocate a workspace")
      },
      recordingOwner: async () => "omo",
      backend: { mode: "direct", recording: port, close: (budget) => local.close(budget) },
      sessionOperations: async (id) => createAtomicOperations({ client, context, sessionId: id }),
      saveIntent: async () => {},
      forgetSession: () => {},
    },
  })
  const sessionID = "ses_parent_settle"
  hooks.onEvent({
    type: "session.created",
    properties: {
      info: {
        id: sessionID,
        directory: link,
        projectID: "p",
        title: "",
        version: "1",
        time: { created: 1, updated: 1 },
      },
    },
  })
  return {
    link,
    port,
    hooks,
    sessionID,
    userPrompt,
    prompt: (text: string, synthetic: boolean) =>
      hooks.onPrompt(
        { sessionID },
        {
          message: {
            id: "msg_parent",
            sessionID,
            role: "user",
            time: { created: 1 },
            agent: "build",
            model: { modelID: "fake", providerID: "fake" },
          },
          parts: [{ type: "text", id: "prt_parent", sessionID, messageID: "msg_parent", text, synthetic }],
        },
      ),
    cleanup: async () => {
      await hooks.dispose()
      await rm(root, { recursive: true, force: true })
    },
  }
}

test("#given a parent session opened through a symlinked directory #when a task settles it mid-turn by that path #then the settle succeeds", async () => {
  // given
  const parent = await parentRecorder()
  try {
    await parent.prompt("spawn a task", false)
    await waitFor(parent.userPrompt, "the parent user-prompt admission")

    // when
    const settled = await settleOpenCodeParent(parent.port, {
      cwd: parent.link,
      sessionId: parent.sessionID,
      untracked: [],
    })

    // then
    expect(settled).toBe(true)
  } finally {
    await parent.cleanup()
  }
})

test("#given a synthetic continuation turn with no real user text #when a task settles the parent mid-turn #then an open turn exists and the settle succeeds", async () => {
  // given
  const parent = await parentRecorder()
  try {
    await parent.prompt("continue the goal\n<!-- OMO_INTERNAL_INITIATOR -->", true)
    const event = await waitFor(parent.userPrompt, "the synthetic turn user-prompt admission")

    // when
    const settled = await settleOpenCodeParent(parent.port, {
      cwd: parent.link,
      sessionId: parent.sessionID,
      untracked: [],
    })

    // then
    expect(event.payload).toMatchObject({ prompt: "continue the goal" })
    expect(settled).toBe(true)
  } finally {
    await parent.cleanup()
  }
})

async function plainHooks(options: {
  readonly host: ReturnType<typeof createOpencodeClient>
  readonly scope?: ActiveAtomicRuntime["scope"]
  readonly recordingTimeoutMs?: number
  readonly recordingEnabled?: boolean
}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "omo-atomic-plain-")))
  await mkdir(join(root, ".atomic"))
  const verbs: string[] = []
  const port: AtomicRecordingPort = {
    record: async (_session, event) => {
      verbs.push(event.verb)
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
  const client = createAtomicClient({
    executable: join(root, "atomic"),
    version,
    environment: {},
    spawn: async () => ({ kind: "exited", exitCode: 0, stdout: "", stderr: "" }),
  })
  const settings = OmoAtomicSettingsSchema.parse({
    enabled: true,
    recording: { timeout_ms: options.recordingTimeoutMs ?? 30_000 },
  })
  const context = createAtomicContextService({ client, policy: settings.context, warn: () => undefined })
  const hooks = createOpenCodeAtomicHooks({
    recordingEnabled: options.recordingEnabled ?? true,
    contextEnabled: false,
    ctx: { directory: root, client: options.host },
    runtime: {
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
      workspaceActive: false,
      teamIsolation: false,
      leaseSeconds: 60,
      mutationRefusal: undefined,
      displaceGit: false,
      scope:
        options.scope ?? (async (cwd) => ({ cwd, repository: root, view: "dev", needsReindex: false, clean: true })),
      workspaceService: async () => {
        throw new Error("The plain hooks test does not allocate a workspace")
      },
      recordingOwner: async () => "omo",
      backend: { mode: "direct", recording: port, close: async () => {} },
      sessionOperations: async (id) => createAtomicOperations({ client, context, sessionId: id }),
      saveIntent: async () => {},
      forgetSession: () => {},
    },
  })
  return {
    root,
    hooks,
    verbs,
    cleanup: async () => {
      await hooks.dispose()
      await rm(root, { recursive: true, force: true })
    },
  }
}

test("#given the host session lookup fails once #when the session is resolved again #then the lookup retries instead of caching the failure", async () => {
  // given
  let lookups = 0
  let directory = ""
  const host = createOpencodeClient({
    baseUrl: "http://opencode.invalid",
    fetch: async (request: Request) => {
      lookups += 1
      if (lookups === 1) return new Response("{}", { status: 503 })
      const id = new URL(request.url).pathname.split("/").pop() ?? ""
      return Response.json({ id, directory, projectID: "p", title: "", version: "1", time: { created: 1, updated: 1 } })
    },
  })
  const plain = await plainHooks({ host, recordingEnabled: false })
  directory = plain.root
  try {
    // when
    const first = await plain.hooks.directoryFor("ses_slow_start")
    const second = await plain.hooks.directoryFor("ses_slow_start")

    // then
    expect(first).toBeUndefined()
    expect(second).toBe(plain.root)
    expect(lookups).toBe(2)
  } finally {
    await plain.cleanup()
  }
})

test("#given a scope lookup slower than two seconds #when a session binds within the configured recording timeout #then it records", async () => {
  // given
  const sessionID = "ses_slow_scope"
  let root = ""
  const scope: ActiveAtomicRuntime["scope"] = (cwd, signal) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => resolve({ cwd, repository: root, view: "dev", needsReindex: false, clean: true }),
        2200,
      )
      signal?.addEventListener("abort", () => {
        clearTimeout(timer)
        reject(new AtomicError("timeout", { operation: "scope", sideEffectsPossible: false }))
      })
    })
  const plain = await plainHooks({ host: hostClient(() => root), scope, recordingTimeoutMs: 5000 })
  root = plain.root
  try {
    // when
    await plain.hooks.onPrompt(
      { sessionID },
      {
        message: {
          id: "msg_slow",
          sessionID,
          role: "user",
          time: { created: 1 },
          agent: "build",
          model: { modelID: "fake", providerID: "fake" },
        },
        parts: [{ type: "text", id: "prt_slow", sessionID, messageID: "msg_slow", text: "edit" }],
      },
    )
    await plain.hooks.dispose()

    // then
    expect(plain.verbs).toEqual(["session-start", "user-prompt"])
  } finally {
    await plain.cleanup()
  }
})

test("#given the atomic-context hook is disabled #when hooks are created #then compaction recovery packets stay available", async () => {
  // given
  const plain = await plainHooks({ host: hostClient(() => undefined) })
  try {
    // when
    const packet = plain.hooks.compactionPacket

    // then
    expect(packet).toBeInstanceOf(Function)
  } finally {
    await plain.cleanup()
  }
})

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
test("#given a symlinked directory and its canonical path #when sameDirectory compares them #then they match", async () => {
  // given
  const root = await realpath(await mkdtemp(join(tmpdir(), "omo-atomic-samedir-")))
  const target = join(root, "repo")
  const link = join(root, "link")
  await mkdir(target, { recursive: true })
  await symlink(target, link)

  try {
    // when
    const matched = await sameDirectory(link, target)
    const unmatched = await sameDirectory(link, root)

    // then
    expect(matched).toBe(true)
    expect(unmatched).toBe(false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
