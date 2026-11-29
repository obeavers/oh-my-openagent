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
import { createOpenCodeAtomicHooks } from "./hooks"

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
