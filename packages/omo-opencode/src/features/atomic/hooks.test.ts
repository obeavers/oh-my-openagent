import { expect, test } from "bun:test"
import { mkdtemp, mkdir, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  createAtomicClient,
  createAtomicContextService,
  createAtomicOperations,
  createLocalRecordingPort,
} from "@oh-my-opencode/atomic-core"
import { OmoAtomicSettingsSchema } from "@oh-my-opencode/omo-config-core"
import { createOpencodeClient } from "@opencode-ai/sdk"
import { unsafeTestValue } from "../../../../../test-support/unsafe-test-value"
import { createOpenCodeAtomicHooks } from "./hooks"
import type { ActiveAtomicRuntime } from "./runtime"
import { settleTaskWorkspace } from "./workspace-recording"

type Recorder = ReturnType<typeof createOpenCodeAtomicHooks>

function turn(hooks: Recorder, directory: string, sessionID: string) {
  const messageID = `msg_${sessionID}`
  const model = { modelID: "fake", providerID: "fake" }
  hooks.onEvent({
    type: "session.created",
    properties: {
      info: { id: sessionID, directory, projectID: "p", title: "", version: "1", time: { created: 1, updated: 1 } },
    },
  })
  const start = hooks.onPrompt(
    { sessionID },
    {
      message: { id: messageID, sessionID, role: "user", time: { created: 1 }, agent: "build", model },
      parts: [{ type: "text", id: `part_${sessionID}`, sessionID, messageID, text: "write the file" }],
    },
  )
  return {
    tool(filePath: string) {
      const input = { sessionID, tool: "write", callID: filePath }
      const args = { filePath, content: "*** Add File: foreign.txt\n" }
      return {
        before: async () => {
          await start
          await hooks.beforeTool(input, { args })
        },
        after: () => hooks.afterTool({ ...input, args }, { title: filePath, output: "written", metadata: {} }),
      }
    },
    stop() {
      hooks.onEvent({
        type: "message.updated",
        properties: {
          info: {
            id: `assistant_${sessionID}`,
            role: "assistant",
            sessionID,
            parentID: messageID,
            ...model,
            mode: "build",
            path: { cwd: directory, root: directory },
            time: { created: 1 },
            cost: 0,
            tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
          },
        },
      })
      hooks.onEvent({ type: "session.idle", properties: { sessionID } })
    },
  }
}

test.each([
  { name: "supported", supported: true, snapshotFails: false, expected: [{ "a.txt": "a-new" }, { "b.txt": "b-new" }] },
  { name: "failed snapshot", supported: true, snapshotFails: true, expected: [undefined, undefined] },
  { name: "unsupported", supported: false, snapshotFails: false, expected: [undefined, undefined] },
])(
  "#given $name #when two OpenCode turns stop #then Atomic receives only the proven scope or the legacy payload",
  async ({ supported, snapshotFails, expected }) => {
    // given
    const directory = await realpath(await mkdtemp(join(tmpdir(), "omo-atomic-hooks-")))
    await mkdir(join(directory, ".atomic"))
    const stops = new Map<string, unknown>()
    const fingerprints = { "a.txt": "a-existing", "foreign.txt": "foreign-existing" }
    let liveSnapshots = 0
    const version = { major: 0, minor: 22, patch: 1, text: "0.22.1" }
    const client = createAtomicClient({
      executable: join(directory, "atomic"),
      version,
      environment: {},
      spawn: async ({ cwd, args, stdin }) => {
        let stdout = ""
        let exitCode = 0
        if (args[3] === "file-snapshot") {
          if (cwd !== directory) {
            stdout = supported ? JSON.stringify({ dirty: [], files: {}, scope_version: 1, view: "dev" }) : ""
            exitCode = supported ? 0 : 2
          } else {
            liveSnapshots += 1
            stdout = snapshotFails
              ? "{}"
              : JSON.stringify({
                  dirty: Object.keys(fingerprints),
                  files: fingerprints,
                  scope_version: 1,
                  view: "dev",
                })
          }
        } else if (args[3] === "stop" && stdin !== undefined) {
          const stop: { session_id: string; record_files?: unknown } = JSON.parse(stdin)
          stops.set(stop.session_id, stop.record_files)
        }
        return { kind: "exited", exitCode, stdout, stderr: "" }
      },
    })
    const settings = OmoAtomicSettingsSchema.parse({ enabled: true })
    const recording = createLocalRecordingPort({
      client,
      repository: directory,
      acquireLock: async () => () => {},
      invalidateContext: () => {},
      warn: () => {},
    })
    const context = createAtomicContextService({ client, policy: settings.context, warn: () => undefined })
    const hooks = createOpenCodeAtomicHooks({
      recordingEnabled: true,
      contextEnabled: false,
      ctx: { directory, client: createOpencodeClient() },
      runtime: {
        kind: "active",
        ready: {
          kind: "ready",
          client,
          executable: client.executable,
          version,
          compatibility: client.compatibility,
          repositoryRoot: directory,
          currentView: "dev",
          identity: "present",
          capabilities: { mutations: true, recording: true },
          hookInstalledAgents: [],
        },
        settings,
        context,
        checkoutRoot: directory,
        isSandbox: false,
        workspaceActive: false,
        teamIsolation: false,
        leaseSeconds: 1,
        mutationRefusal: undefined,
        displaceGit: false,
        scope: async (cwd) => ({ cwd, repository: directory, view: "dev", needsReindex: false }),
        workspaceService: async () => {
          throw new Error("The shared checkout should not use a workspace")
        },
        recordingOwner: async () => "omo",
        backend: { mode: "direct", recording, close: (budget) => recording.close(budget) },
        sessionOperations: async (sessionId) => createAtomicOperations({ client, context, sessionId }),
        saveIntent: async () => {},
        forgetSession: () => {},
      },
    })
    try {
      const a = turn(hooks, directory, "ses_a")
      const b = turn(hooks, directory, "ses_b")
      const editA = a.tool("a.txt")
      const editB = b.tool("b.txt")
      const noOp = a.tool("foreign.txt")

      // when
      await noOp.before()
      await noOp.after()
      await Promise.all([editA.before(), editB.before()])
      Object.assign(fingerprints, { "a.txt": "a-new", "b.txt": "b-new", "foreign.txt": "foreign-new" })
      await Promise.all([editA.after(), editB.after()])
      a.stop()
      b.stop()
      await hooks.dispose()

      // then: both stops exist, even when their scopes are empty or absent.
      expect(stops).toEqual(
        new Map([
          ["ses_a", expected[0]],
          ["ses_b", expected[1]],
        ]),
      )
      expect(liveSnapshots).toBe(supported ? (snapshotFails ? 3 : 6) : 0)
    } finally {
      await hooks.dispose()
      await rm(directory, { recursive: true, force: true })
    }
  },
)

test("#given an unisolated child session #when it runs a turn and deletes #then session-start, stop, and session-end all route through the recording port", async () => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "omo-atomic-child-hooks-")))
  await mkdir(join(directory, ".atomic"))
  const recorded: Array<{ verb: string; payload: Record<string, unknown> }> = []
  const version = { major: 0, minor: 22, patch: 1, text: "0.22.1" }
  const client = createAtomicClient({
    executable: join(directory, "atomic"),
    version,
    environment: {},
    spawn: async ({ cwd, args, stdin }) => {
      if (args[3] === "file-snapshot") {
        if (cwd !== directory) {
          return {
            kind: "exited",
            exitCode: 0,
            stdout: JSON.stringify({ dirty: [], files: {}, scope_version: 1, view: "dev" }),
            stderr: "",
          }
        }
        return {
          kind: "exited",
          exitCode: 0,
          stdout: JSON.stringify({
            dirty: ["child.txt"],
            files: { "child.txt": "hash-after" },
            scope_version: 1,
            view: "dev",
          }),
          stderr: "",
        }
      }
      if (stdin !== undefined) {
        recorded.push({ verb: args[3] ?? "", payload: JSON.parse(stdin) })
      }
      return { kind: "exited", exitCode: 0, stdout: "", stderr: "" }
    },
  })
  const settings = OmoAtomicSettingsSchema.parse({ enabled: true, isolation: { enabled: true } })
  const recording = createLocalRecordingPort({
    client,
    repository: directory,
    acquireLock: async () => () => {},
    invalidateContext: () => {},
    warn: () => {},
  })
  const context = createAtomicContextService({ client, policy: settings.context, warn: () => undefined })
  const hooks = createOpenCodeAtomicHooks({
    recordingEnabled: true,
    contextEnabled: false,
    ctx: { directory, client: createOpencodeClient() },
    runtime: {
      kind: "active",
      ready: {
        kind: "ready",
        client,
        executable: client.executable,
        version,
        compatibility: client.compatibility,
        repositoryRoot: directory,
        currentView: "dev",
        identity: "present",
        capabilities: { mutations: true, recording: true },
        hookInstalledAgents: [],
      },
      settings,
      context,
      checkoutRoot: directory,
      isSandbox: false,
      workspaceActive: true,
      teamIsolation: true,
      leaseSeconds: 1,
      mutationRefusal: undefined,
      displaceGit: false,
      scope: async (cwd) => ({ cwd, repository: directory, view: "dev", needsReindex: false }),
      workspaceService: async () => {
        throw new Error("Unisolated child should not allocate a workspace")
      },
      recordingOwner: async () => "omo",
      backend: { mode: "direct", recording, close: (budget) => recording.close(budget) },
      sessionOperations: async (sessionId) => createAtomicOperations({ client, context, sessionId }),
      saveIntent: async () => {},
      forgetSession: () => {},
    },
  })

  try {
    hooks.onEvent({
      type: "session.created",
      properties: {
        info: {
          id: "ses_child",
          parentID: "ses_parent",
          directory,
          projectID: "p",
          title: "unisolated child",
          version: "1",
          time: { created: 1, updated: 1 },
        },
      },
    })
    const start = hooks.onPrompt(
      { sessionID: "ses_child" },
      {
        message: {
          id: "msg_child",
          sessionID: "ses_child",
          role: "user",
          time: { created: 1 },
          agent: "build",
          model: { modelID: "fake", providerID: "fake" },
        },
        parts: [{ type: "text", id: "prt_child", sessionID: "ses_child", messageID: "msg_child", text: "run bash" }],
      },
    )
    await start
    await hooks.beforeTool(
      { sessionID: "ses_child", tool: "bash", callID: "call_bash" },
      { args: { command: "echo hi > child.txt" } },
    )
    await hooks.afterTool(
      { sessionID: "ses_child", tool: "bash", callID: "call_bash", args: { command: "echo hi > child.txt" } },
      { title: "bash", output: "ok", metadata: {} },
    )
    hooks.onEvent({
      type: "message.updated",
      properties: {
        info: {
          id: "assistant_child",
          role: "assistant",
          sessionID: "ses_child",
          parentID: "msg_child",
          modelID: "fake",
          providerID: "fake",
          mode: "build",
          path: { cwd: directory, root: directory },
          time: { created: 1 },
          cost: 0,
          tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
        },
      },
    })
    hooks.onEvent({ type: "session.idle", properties: { sessionID: "ses_child" } })
    hooks.onEvent({
      type: "session.deleted",
      properties: {
        info: {
          id: "ses_child",
          directory,
          projectID: "p",
          title: "unisolated child",
          version: "1",
          time: { created: 1, updated: 1 },
        },
      },
    })
    await hooks.dispose()

    expect(recorded.map((entry) => entry.verb)).toEqual([
      "session-start",
      "user-prompt",
      "before-tool",
      "after-tool",
      "stop",
      "session-end",
    ])
    expect(recorded[0]?.payload).toMatchObject({ session_id: "ses_child", parent_session_id: "ses_parent" })
    // bash triggers fallbackToTree so record_files is omitted on stop
    expect(recorded[4]?.payload.record_files).toBeUndefined()
  } finally {
    await hooks.dispose()
    await rm(directory, { recursive: true, force: true })
  }
})

test("#given multi-step assistant usage snapshots #when a turn stops and a second turn runs #then stop records deduplicated usage and clears per turn", async () => {
  // given
  const directory = await realpath(await mkdtemp(join(tmpdir(), "omo-atomic-usage-hooks-")))
  await mkdir(join(directory, ".atomic"))
  const stopPayloads: Array<Record<string, unknown>> = []
  const version = { major: 0, minor: 22, patch: 1, text: "0.22.1" }
  const client = createAtomicClient({
    executable: join(directory, "atomic"),
    version,
    environment: {},
    spawn: async ({ args, stdin }) => {
      if (args[3] === "stop" && stdin !== undefined) {
        stopPayloads.push(JSON.parse(stdin))
      }
      return { kind: "exited", exitCode: 0, stdout: "", stderr: "" }
    },
  })
  const settings = OmoAtomicSettingsSchema.parse({ enabled: true })
  const recording = createLocalRecordingPort({
    client,
    repository: directory,
    acquireLock: async () => () => {},
    invalidateContext: () => {},
    warn: () => {},
  })
  const context = createAtomicContextService({ client, policy: settings.context, warn: () => undefined })
  const hooks = createOpenCodeAtomicHooks({
    recordingEnabled: true,
    contextEnabled: false,
    ctx: { directory, client: createOpencodeClient() },
    runtime: {
      kind: "active",
      ready: {
        kind: "ready",
        client,
        executable: client.executable,
        version,
        compatibility: client.compatibility,
        repositoryRoot: directory,
        currentView: "dev",
        identity: "present",
        capabilities: { mutations: true, recording: true },
        hookInstalledAgents: [],
      },
      settings,
      context,
      checkoutRoot: directory,
      isSandbox: false,
      workspaceActive: false,
      teamIsolation: false,
      leaseSeconds: 1,
      mutationRefusal: undefined,
      displaceGit: false,
      scope: async (cwd) => ({ cwd, repository: directory, view: "dev", needsReindex: false }),
      workspaceService: async () => {
        throw new Error("unused")
      },
      recordingOwner: async () => "omo",
      backend: { mode: "direct", recording, close: (budget) => recording.close(budget) },
      sessionOperations: async (sessionId) => createAtomicOperations({ client, context, sessionId }),
      saveIntent: async () => {},
      forgetSession: () => {},
    },
  })

  try {
    const model = { modelID: "claude-sonnet", providerID: "anthropic" }
    hooks.onEvent({
      type: "session.created",
      properties: {
        info: { id: "ses_u", directory, projectID: "p", title: "", version: "1", time: { created: 1, updated: 1 } },
      },
    })

    // when: turn 1 emits repeated snapshots for assistant step 1, plus step 2
    await hooks.onPrompt(
      { sessionID: "ses_u" },
      {
        message: { id: "msg_1", sessionID: "ses_u", role: "user", time: { created: 1 }, agent: "build", model },
        parts: [{ type: "text", id: "p1", sessionID: "ses_u", messageID: "msg_1", text: "first turn" }],
      },
    )
    hooks.onEvent({
      type: "message.updated",
      properties: {
        info: {
          id: "asst_1",
          role: "assistant",
          sessionID: "ses_u",
          parentID: "msg_1",
          ...model,
          mode: "build",
          path: { cwd: directory, root: directory },
          time: { created: 1 },
          cost: 0.005,
          tokens: { input: 20, output: 5, reasoning: 0, cache: { read: 0, write: 0 } },
        },
      },
    })
    hooks.onEvent({
      type: "message.updated",
      properties: {
        info: {
          id: "asst_1",
          role: "assistant",
          sessionID: "ses_u",
          parentID: "msg_1",
          ...model,
          mode: "build",
          path: { cwd: directory, root: directory },
          time: { created: 1, completed: 2 },
          cost: 0.01,
          finish: "tool-calls",
          tokens: { input: 100, output: 20, reasoning: 5, cache: { read: 10, write: 2 } },
        },
      },
    })
    hooks.onEvent({
      type: "message.updated",
      properties: {
        info: {
          id: "asst_2",
          role: "assistant",
          sessionID: "ses_u",
          parentID: "msg_1",
          ...model,
          mode: "build",
          path: { cwd: directory, root: directory },
          time: { created: 3, completed: 4 },
          cost: 0.02,
          finish: "stop",
          tokens: { input: 50, output: 30, reasoning: 0, cache: { read: 4, write: 0 } },
        },
      },
    })
    hooks.onEvent({ type: "session.idle", properties: { sessionID: "ses_u" } })

    // turn 2 has zero tokens reported -> should not inherit turn 1 usage
    await hooks.onPrompt(
      { sessionID: "ses_u" },
      {
        message: { id: "msg_2", sessionID: "ses_u", role: "user", time: { created: 5 }, agent: "build", model },
        parts: [{ type: "text", id: "p2", sessionID: "ses_u", messageID: "msg_2", text: "second turn" }],
      },
    )
    hooks.onEvent({
      type: "message.updated",
      properties: {
        info: {
          id: "asst_3",
          role: "assistant",
          sessionID: "ses_u",
          parentID: "msg_2",
          ...model,
          mode: "build",
          path: { cwd: directory, root: directory },
          time: { created: 5 },
          cost: 0,
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        },
      },
    })
    hooks.onEvent({ type: "session.idle", properties: { sessionID: "ses_u" } })
    await hooks.dispose()

    // then
    expect(stopPayloads).toHaveLength(2)
    expect(stopPayloads[0]).toMatchObject({
      turn_number: 1,
      input_tokens: 150,
      output_tokens: 50,
      reasoning_tokens: 5,
      cache_read_tokens: 14,
      cache_write_tokens: 2,
      step_count: 2,
      cost_usd: 0.03,
      finish_reason: "stop",
    })
    expect(stopPayloads[1]).not.toHaveProperty("input_tokens")
    expect(stopPayloads[1]).not.toHaveProperty("step_count")
  } finally {
    await hooks.dispose()
    await rm(directory, { recursive: true, force: true })
  }
})

test("#given a parent session with one recorded prompt #when a non-sandbox child starts #then sessionFork runs with 0-indexed atTurn before session-start", async () => {
  // given
  const directory = await realpath(await mkdtemp(join(tmpdir(), "omo-atomic-fork-child-")))
  await mkdir(join(directory, ".atomic"))
  const calls: Array<{ kind: string; args: readonly string[]; payload?: Record<string, unknown> }> = []
  const version = { major: 0, minor: 22, patch: 1, text: "0.22.1" }
  const client = createAtomicClient({
    executable: join(directory, "atomic"),
    version,
    environment: {},
    spawn: async ({ args, stdin }) => {
      if (args[0] === "session" && args[1] === "show") {
        return {
          kind: "exited",
          exitCode: 0,
          stdout: JSON.stringify([
            {
              session_id: "ses_parent",
              json_path: join(directory, ".atomic", "sessions", "ses_parent.json"),
              view_name: "dev",
              parent_view: null,
              first_provenance: null,
              latest_provenance: null,
              turn_count: 2,
              started_at: 1,
              ended_at: null,
              status: "active",
            },
            [],
          ]),
          stderr: "",
        }
      }
      if (args[0] === "session" && args[1] === "fork") {
        calls.push({ kind: "session-fork", args })
        return {
          kind: "exited",
          exitCode: 0,
          stdout: [
            "Forked session ses_parent",
            "  Parent manifest: P1",
            "  Child session: ses_child",
            "  Child manifest: C1",
            "  Fork turn: 0",
          ].join("\n"),
          stderr: "",
        }
      }
      if (args[0] === "agent" && args[1] === "hooks" && args[3] === "file-snapshot") {
        return {
          kind: "exited",
          exitCode: 0,
          stdout: JSON.stringify({ dirty: [], files: {}, scope_version: 1, view: "dev" }),
          stderr: "",
        }
      }
      if (args[0] === "agent" && args[1] === "hooks" && stdin !== undefined) {
        calls.push({ kind: `hook:${args[3]}`, args, payload: JSON.parse(stdin) })
      }
      return { kind: "exited", exitCode: 0, stdout: "", stderr: "" }
    },
  })
  const settings = OmoAtomicSettingsSchema.parse({ enabled: true })
  const recording = createLocalRecordingPort({
    client,
    repository: directory,
    acquireLock: async () => () => {},
    invalidateContext: () => {},
    warn: () => {},
  })
  const context = createAtomicContextService({ client, policy: settings.context, warn: () => undefined })
  const hooks = createOpenCodeAtomicHooks({
    recordingEnabled: true,
    contextEnabled: false,
    ctx: { directory, client: createOpencodeClient() },
    runtime: {
      kind: "active",
      ready: {
        kind: "ready",
        client,
        executable: client.executable,
        version,
        compatibility: client.compatibility,
        repositoryRoot: directory,
        currentView: "dev",
        identity: "present",
        capabilities: { mutations: true, recording: true },
        hookInstalledAgents: [],
      },
      settings,
      context,
      checkoutRoot: directory,
      isSandbox: false,
      workspaceActive: false,
      teamIsolation: false,
      leaseSeconds: 1,
      mutationRefusal: undefined,
      displaceGit: false,
      scope: async (cwd) => ({ cwd, repository: directory, view: "dev", needsReindex: false }),
      workspaceService: async () => {
        throw new Error("unused")
      },
      recordingOwner: async () => "omo",
      backend: { mode: "direct", recording, close: (budget) => recording.close(budget) },
      sessionOperations: async (sessionId) => createAtomicOperations({ client, context, sessionId }),
      saveIntent: async () => {},
      forgetSession: () => {},
    },
  })

  try {
    // when: parent records 1st prompt, then child session is created
    const parent = turn(hooks, directory, "ses_parent")
    await hooks.onPrompt(
      { sessionID: "ses_parent" },
      {
        message: {
          id: "msg_parent_extra",
          sessionID: "ses_parent",
          role: "user",
          time: { created: 2 },
          agent: "build",
          model: { modelID: "fake", providerID: "fake" },
        },
        parts: [{ type: "text", id: "prt_p2", sessionID: "ses_parent", messageID: "msg_parent_extra", text: "turn 2" }],
      },
    )
    hooks.onEvent({
      type: "session.created",
      properties: {
        info: {
          id: "ses_child",
          parentID: "ses_parent",
          directory,
          projectID: "p",
          title: "child",
          version: "1",
          time: { created: 3, updated: 3 },
        },
      },
    })
    parent.stop()
    await hooks.dispose()

    // then: session fork runs with 0-indexed atTurn=1 (2 prompts seen) before child session-start
    const forkIndex = calls.findIndex((entry) => entry.kind === "session-fork")
    const childStartIndex = calls.findIndex(
      (entry) => entry.kind === "hook:session-start" && entry.payload?.session_id === "ses_child",
    )
    expect(forkIndex).toBeGreaterThanOrEqual(0)
    expect(childStartIndex).toBeGreaterThan(forkIndex)
    expect(calls[forkIndex]?.args).toEqual([
      "session",
      "fork",
      "--no-color",
      "--at-turn=1",
      "--child=ses_child",
      "--",
      "ses_parent",
    ])
  } finally {
    await hooks.dispose()
    await rm(directory, { recursive: true, force: true })
  }
})

test("#given a sandbox child session #when it binds #then sessionFork runs against repository root before session-start", async () => {
  // given
  const root = await realpath(await mkdtemp(join(tmpdir(), "omo-atomic-fork-sandbox-")))
  const sandbox = join(root, "sandbox")
  await mkdir(join(root, ".atomic"), { recursive: true })
  await mkdir(sandbox)
  const order: Array<{ step: string; cwd?: string; args?: readonly string[] }> = []
  const version = { major: 0, minor: 22, patch: 1, text: "0.22.1" }
  const client = createAtomicClient({
    executable: join(root, "atomic"),
    version,
    environment: {},
    spawn: async ({ cwd, args }) => {
      if (args[0] === "session" && args[1] === "show") {
        order.push({ step: "session-show", cwd, args })
        return {
          kind: "exited",
          exitCode: 0,
          stdout: JSON.stringify([{ session_id: "ses_lead", turn_count: 1 }, []]),
          stderr: "",
        }
      }
      if (args[0] === "session" && args[1] === "fork") {
        order.push({ step: "session-fork", cwd, args })
        return {
          kind: "exited",
          exitCode: 0,
          stdout: [
            "Forked session ses_lead",
            "  Parent manifest: P1",
            "  Child session: ses_sandbox_child",
            "  Child manifest: C1",
            "  Fork turn: 0",
          ].join("\n"),
          stderr: "",
        }
      }
      return { kind: "exited", exitCode: 0, stdout: "", stderr: "" }
    },
  })
  const settings = OmoAtomicSettingsSchema.parse({ enabled: true })
  const context = createAtomicContextService({ client, policy: settings.context, warn: () => undefined })
  const host = createOpencodeClient({
    baseUrl: "http://opencode.invalid",
    fetch: async () =>
      Response.json({
        id: "ses_sandbox_child",
        directory: sandbox,
        projectID: "p",
        title: "sandbox child",
        version: "1",
        time: { created: 1, updated: 1 },
      }),
  })
  const hooks = createOpenCodeAtomicHooks({
    recordingEnabled: true,
    contextEnabled: false,
    ctx: { directory: root, client: host },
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
        workspace: {
          schema_version: 1,
          provider: "atomic",
          workspace_id: `atomic-${"b".repeat(32)}`,
          repository_root: root,
          source_view: "dev",
          view: `atomic-${"b".repeat(32)}`,
          target_view: "dev",
          base_dir: sandbox,
          sandbox_dir: sandbox,
          relative_cwd: ".",
          owner: {
            host: { pid: 1 },
            child: { kind: "host-session", socket: "socket", session_path: "ses_sandbox_child" },
          },
          session_id: "ses_lead:task:00000000-0000-4000-8000-000000000003",
          recorder_session_id: "ses_lead",
          executor: "opencode",
          work_item: "work",
          lease_seconds: 60,
          lifecycle_run_id: "00000000-0000-4000-8000-000000000001",
          lifecycle_ended: false,
          base_state: "A".repeat(52),
          phase: "running",
          operation_id: "00000000-0000-4000-8000-000000000002",
        },
      }),
      workspaceService: async () => {
        throw new Error("unused")
      },
      recordingOwner: async () => "omo",
      backend: {
        mode: "direct",
        recording: {
          record: async (_session, event) => {
            order.push({ step: `record:${event.verb}` })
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
        },
        close: async () => {},
      },
      sessionOperations: async (sessionId) => createAtomicOperations({ client, context, sessionId }),
      saveIntent: async () => {},
      forgetSession: () => {},
    },
  })

  try {
    // when
    await hooks.onPrompt(
      { sessionID: "ses_sandbox_child" },
      {
        message: {
          id: "msg_sb",
          sessionID: "ses_sandbox_child",
          role: "user",
          time: { created: 1 },
          agent: "build",
          model: { modelID: "fake", providerID: "fake" },
        },
        parts: [{ type: "text", id: "prt_sb", sessionID: "ses_sandbox_child", messageID: "msg_sb", text: "go" }],
      },
    )
    await hooks.dispose()

    // then
    expect(order.map((entry) => entry.step)).toEqual([
      "session-show",
      "session-fork",
      "record:session-start",
      "record:user-prompt",
    ])
    expect(order[1]?.cwd).toBe(root)
    expect(order[1]?.args).toEqual([
      "session",
      "fork",
      "--no-color",
      "--at-turn=0",
      "--child=ses_sandbox_child",
      "--",
      "ses_lead",
    ])
  } finally {
    await hooks.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

test("#given sessionFork fails with version_unsupported #when a child starts #then child session-start recording still succeeds", async () => {
  // given
  const directory = await realpath(await mkdtemp(join(tmpdir(), "omo-atomic-fork-degrade-")))
  await mkdir(join(directory, ".atomic"))
  const recorded: string[] = []
  const version = { major: 0, minor: 23, patch: 0, text: "0.23.0" }
  const client = createAtomicClient({
    executable: join(directory, "atomic-no-fork"),
    version,
    environment: {},
    spawn: async ({ args, stdin }) => {
      if (args.includes("--help")) {
        return { kind: "exited", exitCode: 0, stdout: "usage: atomic session\n", stderr: "" }
      }
      if (args[0] === "agent" && args[1] === "hooks" && args[3] === "file-snapshot") {
        return {
          kind: "exited",
          exitCode: 0,
          stdout: JSON.stringify({ dirty: [], files: {}, scope_version: 1, view: "dev" }),
          stderr: "",
        }
      }
      if (args[0] === "agent" && args[1] === "hooks" && stdin === "{}") {
        return { kind: "exited", exitCode: 0, stdout: "", stderr: "hooks: no Atomic repository for /tmp" }
      }
      if (args[0] === "agent" && args[1] === "hooks" && stdin !== undefined) {
        const parsed: { session_id?: string } = JSON.parse(stdin)
        recorded.push(`${parsed.session_id}:${args[3]}`)
      }
      return { kind: "exited", exitCode: 0, stdout: "", stderr: "" }
    },
  })
  const settings = OmoAtomicSettingsSchema.parse({ enabled: true })
  const recording = createLocalRecordingPort({
    client,
    repository: directory,
    acquireLock: async () => () => {},
    invalidateContext: () => {},
    warn: () => {},
  })
  const context = createAtomicContextService({ client, policy: settings.context, warn: () => undefined })
  const hooks = createOpenCodeAtomicHooks({
    recordingEnabled: true,
    contextEnabled: false,
    ctx: { directory, client: createOpencodeClient() },
    runtime: {
      kind: "active",
      ready: {
        kind: "ready",
        client,
        executable: client.executable,
        version,
        compatibility: client.compatibility,
        repositoryRoot: directory,
        currentView: "dev",
        identity: "present",
        capabilities: { mutations: true, recording: true },
        hookInstalledAgents: [],
      },
      settings,
      context,
      checkoutRoot: directory,
      isSandbox: false,
      workspaceActive: false,
      teamIsolation: false,
      leaseSeconds: 1,
      mutationRefusal: undefined,
      displaceGit: false,
      scope: async (cwd) => ({ cwd, repository: directory, view: "dev", needsReindex: false }),
      workspaceService: async () => {
        throw new Error("unused")
      },
      recordingOwner: async () => "omo",
      backend: { mode: "direct", recording, close: (budget) => recording.close(budget) },
      sessionOperations: async (sessionId) => createAtomicOperations({ client, context, sessionId }),
      saveIntent: async () => {},
      forgetSession: () => {},
    },
  })

  try {
    // when
    const parent = turn(hooks, directory, "ses_parent")
    hooks.onEvent({
      type: "session.created",
      properties: {
        info: {
          id: "ses_child",
          parentID: "ses_parent",
          directory,
          projectID: "p",
          title: "child",
          version: "1",
          time: { created: 2, updated: 2 },
        },
      },
    })
    parent.stop()
    await hooks.dispose()

    // then
    expect(recorded).toContain("ses_child:session-start")
  } finally {
    await hooks.dispose()
    await rm(directory, { recursive: true, force: true })
  }
})
test("#given a sandbox child with an open turn #when settleTaskWorkspace runs before session.idle #then stop is emitted once before drain and late idle is deduped", async () => {
  // given
  const root = await realpath(await mkdtemp(join(tmpdir(), "omo-atomic-force-close-")))
  const sandbox = join(root, "sandbox")
  await mkdir(join(root, ".atomic"), { recursive: true })
  await mkdir(sandbox)
  const events: string[] = []
  let turnOpen = false
  let ended = false
  const version = { major: 0, minor: 22, patch: 1, text: "0.22.1" }
  const client = createAtomicClient({
    executable: join(root, "atomic"),
    version,
    environment: {},
    spawn: async () => ({ kind: "exited", exitCode: 0, stdout: "", stderr: "" }),
  })
  const settings = OmoAtomicSettingsSchema.parse({ enabled: true, isolation: { promotion: "manual" } })
  const context = createAtomicContextService({ client, policy: settings.context, warn: () => undefined })
  const descriptor = {
    schema_version: 1 as const,
    provider: "atomic" as const,
    workspace_id: `atomic-${"c".repeat(32)}`,
    repository_root: root,
    source_view: "dev",
    view: `atomic-${"c".repeat(32)}`,
    target_view: "dev",
    base_dir: sandbox,
    sandbox_dir: sandbox,
    relative_cwd: ".",
    owner: {
      host: { pid: 1 },
      child: { kind: "host-session" as const, socket: "socket", session_path: "ses_sync_child" },
    },
    session_id: "ses_lead:task:00000000-0000-4000-8000-000000000010",
    executor: "opencode" as const,
    work_item: "work",
    lease_seconds: 60,
    lifecycle_run_id: "00000000-0000-4000-8000-000000000011",
    lifecycle_ended: false,
    base_state: "A".repeat(52),
    phase: "running" as const,
    operation_id: "00000000-0000-4000-8000-000000000012",
  }
  const host = createOpencodeClient({
    baseUrl: "http://opencode.invalid",
    fetch: async () =>
      Response.json({
        id: "ses_sync_child",
        directory: sandbox,
        projectID: "p",
        title: "sync child",
        version: "1",
        time: { created: 1, updated: 1 },
      }),
  })
  const hooks = createOpenCodeAtomicHooks({
    recordingEnabled: true,
    contextEnabled: false,
    ctx: { directory: root, client: host },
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
        workspace: descriptor,
      }),
      workspaceService: async () =>
        unsafeTestValue<Awaited<ReturnType<ActiveAtomicRuntime["workspaceService"]>>>({
          stop: async (_id: string, settle: () => Promise<void>) => {
            await settle()
            events.push("workspace:stop")
            return descriptor
          },
        }),
      recordingOwner: async () => "omo",
      backend: {
        mode: "direct",
        recording: {
          record: async (_session, event) => {
            events.push(`record:${event.verb}`)
            if (event.verb === "user-prompt") turnOpen = true
            if (event.verb === "stop") turnOpen = false
            if (event.verb === "session-end") ended = true
            return "queued"
          },
          flush: async () => {
            events.push(`flush:turnOpen=${String(turnOpen)}:ended=${String(ended)}`)
            return {
              pending: 0,
              blocked: false,
              started: true,
              ended,
              turnOpen,
              correlation: "complete",
              ackedVerbs: ["session-start", "user-prompt", "stop", ...(ended ? ["session-end"] : [])],
            }
          },
          close: async () => {},
        },
        close: async () => {},
      },
      sessionOperations: async (sessionId) => createAtomicOperations({ client, context, sessionId }),
      saveIntent: async () => {},
      forgetSession: () => {},
    },
  })

  try {
    // when
    await hooks.onPrompt(
      { sessionID: "ses_sync_child" },
      {
        message: {
          id: "msg_sync_1",
          sessionID: "ses_sync_child",
          role: "user",
          time: { created: 1 },
          agent: "build",
          model: { modelID: "fake", providerID: "fake" },
        },
        parts: [{ type: "text", id: "prt_s1", sessionID: "ses_sync_child", messageID: "msg_sync_1", text: "do work" }],
      },
    )
    await settleTaskWorkspace("ses_sync_child", "completed")
    hooks.onEvent({ type: "session.idle", properties: { sessionID: "ses_sync_child" } })
    await hooks.dispose()

    // then
    expect(events).toEqual([
      "record:session-start",
      "record:user-prompt",
      "record:stop",
      "flush:turnOpen=false:ended=false",
      "record:session-end",
      "flush:turnOpen=false:ended=true",
      "workspace:stop",
    ])
  } finally {
    await hooks.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

test("#given a runtime with disposeWorkspaceService #when hooks.dispose runs #then workspace service is disposed before backend close", async () => {
  // given
  const directory = await realpath(await mkdtemp(join(tmpdir(), "omo-atomic-dispose-order-")))
  await mkdir(join(directory, ".atomic"))
  const order: string[] = []
  const version = { major: 0, minor: 22, patch: 1, text: "0.22.1" }
  const client = createAtomicClient({
    executable: join(directory, "atomic"),
    version,
    environment: {},
    spawn: async () => ({ kind: "exited", exitCode: 0, stdout: "", stderr: "" }),
  })
  const settings = OmoAtomicSettingsSchema.parse({ enabled: true })
  const context = createAtomicContextService({ client, policy: settings.context, warn: () => undefined })
  const hooks = createOpenCodeAtomicHooks({
    recordingEnabled: false,
    contextEnabled: false,
    ctx: { directory, client: createOpencodeClient() },
    runtime: {
      kind: "active",
      ready: {
        kind: "ready",
        client,
        executable: client.executable,
        version,
        compatibility: client.compatibility,
        repositoryRoot: directory,
        currentView: "dev",
        identity: "present",
        capabilities: { mutations: true, recording: true },
        hookInstalledAgents: [],
      },
      settings,
      context,
      checkoutRoot: directory,
      isSandbox: false,
      workspaceActive: false,
      teamIsolation: false,
      leaseSeconds: 1,
      mutationRefusal: undefined,
      displaceGit: false,
      scope: async (cwd) => ({ cwd, repository: directory, view: "dev", needsReindex: false }),
      workspaceService: async () => {
        throw new Error("unused")
      },
      disposeWorkspaceService: async () => {
        order.push("workspaceService:dispose")
      },
      recordingOwner: async () => "omo",
      backend: {
        mode: "direct",
        close: async () => {
          order.push("backend:close")
        },
      },
      sessionOperations: async (sessionId) => createAtomicOperations({ client, context, sessionId }),
      saveIntent: async () => {},
      forgetSession: () => {},
    },
  })

  try {
    // when
    await hooks.dispose()

    // then
    expect(order).toEqual(["workspaceService:dispose", "backend:close"])
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test("#given a parent with more in-memory prompts than Atomic turn_count #when a child starts #then sessionFork derives atTurn from sessionShow instead of seen count", async () => {
  // given
  const directory = await realpath(await mkdtemp(join(tmpdir(), "omo-atomic-fork-show-")))
  await mkdir(join(directory, ".atomic"))
  const forkArgs: Array<readonly string[]> = []
  const version = { major: 0, minor: 22, patch: 1, text: "0.22.1" }
  const client = createAtomicClient({
    executable: join(directory, "atomic"),
    version,
    environment: {},
    spawn: async ({ args }) => {
      if (args[0] === "session" && args[1] === "show") {
        return {
          kind: "exited",
          exitCode: 0,
          stdout: JSON.stringify([{ session_id: "ses_parent", turn_count: 1 }, []]),
          stderr: "",
        }
      }
      if (args[0] === "session" && args[1] === "fork") {
        forkArgs.push(args)
        return {
          kind: "exited",
          exitCode: 0,
          stdout: "Forked session ses_parent\n  Child session: ses_child\n",
          stderr: "",
        }
      }
      if (args[0] === "agent" && args[1] === "hooks" && args[3] === "file-snapshot") {
        return {
          kind: "exited",
          exitCode: 0,
          stdout: JSON.stringify({ dirty: [], files: {}, scope_version: 1, view: "dev" }),
          stderr: "",
        }
      }
      return { kind: "exited", exitCode: 0, stdout: "", stderr: "" }
    },
  })
  const settings = OmoAtomicSettingsSchema.parse({ enabled: true })
  const recording = createLocalRecordingPort({
    client,
    repository: directory,
    acquireLock: async () => () => {},
    invalidateContext: () => {},
    warn: () => {},
  })
  const context = createAtomicContextService({ client, policy: settings.context, warn: () => undefined })
  const hooks = createOpenCodeAtomicHooks({
    recordingEnabled: true,
    contextEnabled: false,
    ctx: { directory, client: createOpencodeClient() },
    runtime: {
      kind: "active",
      ready: {
        kind: "ready",
        client,
        executable: client.executable,
        version,
        compatibility: client.compatibility,
        repositoryRoot: directory,
        currentView: "dev",
        identity: "present",
        capabilities: { mutations: true, recording: true },
        hookInstalledAgents: [],
      },
      settings,
      context,
      checkoutRoot: directory,
      isSandbox: false,
      workspaceActive: false,
      teamIsolation: false,
      leaseSeconds: 1,
      mutationRefusal: undefined,
      displaceGit: false,
      scope: async (cwd) => ({ cwd, repository: directory, view: "dev", needsReindex: false }),
      workspaceService: async () => {
        throw new Error("unused")
      },
      recordingOwner: async () => "omo",
      backend: { mode: "direct", recording, close: (budget) => recording.close(budget) },
      sessionOperations: async (sessionId) => createAtomicOperations({ client, context, sessionId }),
      saveIntent: async () => {},
      forgetSession: () => {},
    },
  })

  try {
    // when: 3 in-memory prompts seen on parent, while Atomic sessionShow reports turn_count: 1
    const parent = turn(hooks, directory, "ses_parent")
    for (const id of ["msg_2", "msg_3"]) {
      await hooks.onPrompt(
        { sessionID: "ses_parent" },
        {
          message: {
            id,
            sessionID: "ses_parent",
            role: "user",
            time: { created: 2 },
            agent: "build",
            model: { modelID: "fake", providerID: "fake" },
          },
          parts: [{ type: "text", id: `prt_${id}`, sessionID: "ses_parent", messageID: id, text: "next" }],
        },
      )
    }
    hooks.onEvent({
      type: "session.created",
      properties: {
        info: {
          id: "ses_child",
          parentID: "ses_parent",
          directory,
          projectID: "p",
          title: "child",
          version: "1",
          time: { created: 3, updated: 3 },
        },
      },
    })
    parent.stop()
    await hooks.dispose()

    // then: uses sessionShow turn_count (1 -> --at-turn=0), never in-memory seen count (3 -> --at-turn=2)
    expect(forkArgs).toHaveLength(1)
    expect(forkArgs[0]).toContain("--at-turn=0")
  } finally {
    await hooks.dispose()
    await rm(directory, { recursive: true, force: true })
  }
})
