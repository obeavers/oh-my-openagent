import { test, expect } from "bun:test"
import { mkdirSync, mkdtempSync, writeFileSync, rmSync, existsSync, realpathSync, readFileSync } from "node:fs"
import { createServer } from "node:net"
import { once } from "node:events"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { OmoAtomicSettingsSchema } from "@oh-my-opencode/omo-config-core"
import { spawnAtomicProcess } from "@oh-my-opencode/atomic-core"
import { connectAtomicBackend, inspectAtomicBroker, runAtomicBrokerCli, brokerPaths } from "../index"
import { createBrokerConnection } from "./broker-connection"
import { resolveAtomicBrokerMode } from "./broker-mode"
import { createBrokerTransport } from "./broker-transport"
import { ConnectionLost } from "./broker-connection"
const settings = OmoAtomicSettingsSchema.parse({ enabled: true })
test("given an unauthorized or disabled policy when connecting then even a missing cwd is not accessed", async () => {
  for (const [enabled, authorized, kind] of [
    [false, false, "disabled"],
    [true, false, "unauthorized"],
  ] as const) {
    const backend = await connectAtomicBackend({
      cwd: "/missing/cwd",
      environment: {},
      daemon: { executable: "missing", args: [] },
      policy: { settings: { ...settings, enabled }, authorized },
      platform: "linux",
      spawn: () => {
        throw new Error("unexpected spawn")
      },
    })
    expect(backend.probe.kind).toBe(kind)
  }
  expect(resolveAtomicBrokerMode({ settings, platform: "win32" })).toBe("direct")
})
test("given an invalid CLI command when invoked then it cannot start a daemon", async () => {
  await expect(runAtomicBrokerCli(["invalid"], {})).rejects.toThrow()
})
test.each([
  [false, true, 1, 1],
  [true, false, 2, 0],
  [true, true, 1, 0],
] as const)(
  "given written=%p mutation=%p when disconnected then socket attempts=%i local executions=%i",
  async (written, mutation, socketCalls, localCalls) => {
    let socket = 0,
      cli = 0
    const transport = createBrokerTransport(
      {
        async request() {
          if (++socket === 1) throw new ConnectionLost("exec", written, mutation)
          return { stdout: "remote" }
        },
        close() {},
      },
      {
        kind: "cli",
        async execute() {
          cli++
          return "local"
        },
      },
    )
    const result = transport.execute({ operation: "test", args: [], mutation }, { cwd: "/" })
    if (written && mutation) await expect(result).rejects.toMatchObject({ sideEffectsPossible: true })
    else expect(await result).toBe(written ? "remote" : "local")
    expect([socket, cli]).toEqual([socketCalls, localCalls])
  },
)
test("given a read that accepts a report exit when executed over the broker then it runs locally and the socket stays idle", async () => {
  // given
  let socket = 0
  const local: unknown[] = []
  const transport = createBrokerTransport(
    {
      async request() {
        socket++
        return { stdout: "remote" }
      },
      close() {},
    },
    {
      kind: "cli",
      async execute(command) {
        local.push(command.acceptsReport)
        return "local"
      },
    },
  )
  const acceptsReport = () => true
  // when
  const stdout = await transport.execute(
    { operation: "query validate", args: [], mutation: false, acceptsReport },
    { cwd: "/" },
  )
  // then
  expect(stdout).toBe("local")
  expect(local).toEqual([acceptsReport])
  expect(socket).toBe(0)
})
test("given a read with serializable acceptedExitCodes when executed over the broker then it crosses the wire without acceptsReport", async () => {
  // given
  const sent: unknown[] = []
  let localCalls = 0
  const transport = createBrokerTransport(
    {
      request: async (_method, params) => {
        sent.push(params)
        return { stdout: '{"valid":false}' }
      },
      close: async () => {},
    },
    {
      kind: "cli",
      async execute() {
        localCalls += 1
        return "local"
      },
    },
  )
  const acceptsReport = () => true

  // when
  const stdout = await transport.execute(
    {
      operation: "intent validate",
      args: ["intent", "validate", "--json"],
      mutation: false,
      acceptedExitCodes: [0, 2],
      acceptsReport,
    },
    { cwd: "/repo" },
  )

  // then
  expect(stdout).toBe('{"valid":false}')
  expect(localCalls).toBe(0)
  expect(sent).toEqual([
    {
      cwd: "/repo",
      command: {
        operation: "intent validate",
        args: ["intent", "validate", "--json"],
        mutation: false,
        acceptedExitCodes: [0, 2],
      },
    },
  ])
})
async function daemonFixture() {
  const root = realpathSync(mkdtempSync(join(process.platform === "darwin" ? "/tmp" : tmpdir(), "bc-"))),
    home = join(root, "h"),
    repo = join(root, "repo"),
    binaryPath = join(root, "atomic"),
    environment = { HOME: home, PATH: process.env.PATH ?? "", TMPDIR: root, OMO_ATOMIC_BROKER_DIR: join(root, "b") }
  mkdirSync(home)
  mkdirSync(join(repo, ".atomic"), { recursive: true })
  writeFileSync(join(repo, "case.json"), JSON.stringify({ row: "H", sessionId: "sess", verb: "stop" }))
  writeFileSync(
    binaryPath,
    `#!/bin/sh\nexec "${process.execPath}" "${join(import.meta.dirname, "../__fixtures__/fake-atomic.mjs")}" "$@"\n`,
    { mode: 0o700 },
  )
  const exitListener = createServer()
  const listening = once(exitListener, "listening")
  exitListener.listen(0, "127.0.0.1")
  await listening
  const address = exitListener.address()
  if (!address || typeof address === "string") throw new Error("missing exit listener")
  const paths = await brokerPaths({ repository: repo, binaryPath, environment })
  const connect = (transport: "auto" | "cli" | "reactor" | "napi" = "cli") =>
    connectAtomicBackend({
      cwd: repo,
      environment,
      policy: { settings: { ...settings, binary_path: binaryPath, broker: { transport } }, authorized: true },
      platform: process.platform,
      spawn: spawnAtomicProcess,
      daemon: {
        executable: process.execPath,
        args: [join(import.meta.dirname, "../__fixtures__/cli-child.ts"), String(address.port), "daemon"],
      },
    })
  const daemonExit = () => {
    const exited = once(exitListener, "connection", { signal: AbortSignal.timeout(15000) })
    void exited.catch(() => {})
    return exited
  }
  return { root, home, repo, paths, exitListener, connect, daemonExit }
}
test("given an enabled repository when connecting through the public API then one real daemon serves context, recording, health and retire", async () => {
  if (process.platform === "win32") return
  const { root, home, repo, paths, exitListener, connect, daemonExit } = await daemonFixture()
  const exited = daemonExit()
  const raw = createBrokerConnection(paths, async () => {})
  let backend: Awaited<ReturnType<typeof connectAtomicBackend>> | undefined
  try {
    expect((await inspectAtomicBroker(paths)).running).toBe(false)
    expect(existsSync(paths.dir)).toBe(false)
    backend = await connect()
    expect(backend.mode).toBe("broker")
    expect(backend.probe.kind).toBe("ready")
    expect((await inspectAtomicBroker(paths)).running).toBe(true)
    const scope = await backend.scope(repo)
    expect(scope.state).toBe("merkle")
    const context = backend.context(settings.context, () => {})
    const [candidate] = JSON.parse(
      readFileSync(
        join(import.meta.dirname, "../../../atomic-core/src/__fixtures__/0.22.1/vault-candidates-json.txt"),
        "utf8",
      ),
    ).candidates
    expect(await context.retrieve({ scope, sessionId: "sess" })).toMatchObject({
      stale: false,
      selectedMemoryIds: [candidate.memory_id],
      reference: expect.stringContaining(candidate.revision_hash),
    })
    await expect(raw.request("atomic/scope", { cwd: home })).rejects.toMatchObject({ code: "ownership_mismatch" })
    const { createHash } = await import("node:crypto")
    const id = "atomic-" + "1".repeat(32),
      unregistered = join(home, ".omo", "atomic", "wt", createHash("sha256").update(repo).digest("hex"), id, "tree")
    mkdirSync(unregistered, { recursive: true })
    writeFileSync(join(unregistered, ".atomic-sandbox"), JSON.stringify({ canonical: repo, view: id }))
    await expect(raw.request("atomic/scope", { cwd: unregistered })).rejects.toMatchObject({
      code: "ownership_mismatch",
    })
    if (backend.probe.kind !== "ready" || !backend.recording) throw new Error("missing ready backend")
    expect((await backend.probe.client.status({ cwd: repo })).view).toBe("main")
    const session = {
      cwd: repo,
      repository: repo,
      checkout: repo,
      generation: 1,
      sessionId: "sess",
      owner: "omo",
      agent: "opencode",
      timeoutMs: 5000,
    } as const
    expect(
      await backend.recording.record(session, {
        agent: "opencode",
        verb: "session-start",
        payload: { session_id: "sess" },
      }),
    ).toBe("queued")
    expect((await backend.recording.flush(session, { timeoutMs: 5000 })).pending).toBe(0)
    expect((await backend.health("sess")).healthy).toBe(true)
  } finally {
    await backend?.close({ timeoutMs: 250 })
    if (existsSync(paths.owner)) {
      await raw.request("omo/retire", {})
      const [socket] = await exited
      socket.destroy()
      expect(existsSync(paths.owner)).toBe(false)
    }
    exitListener.close()
    raw.close()
    rmSync(root, { recursive: true, force: true })
  }
})
test("given a transport the broker cannot verify when a client connects then the daemon keeps the CLI transport with the reason, and a client asking for another transport restarts it once", async () => {
  if (process.platform === "win32") return
  const { root, repo, paths, exitListener, connect, daemonExit } = await daemonFixture()
  const raw = createBrokerConnection(paths, async () => {})
  const backends: Awaited<ReturnType<typeof connectAtomicBackend>>[] = []
  try {
    // given
    const firstExit = daemonExit()
    backends.push(await connect("napi"))
    const first = await inspectAtomicBroker(paths)
    if (!first.running) throw new Error("the first broker is not running")

    // when
    backends.push(await connect("cli"))
    const [firstSocket] = await firstExit
    firstSocket.destroy()
    const second = await inspectAtomicBroker(paths)
    if (!second.running) throw new Error("the second broker is not running")
    backends.push(await connect("cli"))
    const third = await inspectAtomicBroker(paths)

    // then
    expect(backends.map((backend) => [backend.mode, backend.probe.kind])).toEqual(Array(3).fill(["broker", "ready"]))
    expect(first.transport).toEqual({
      requested: "napi",
      active: "cli",
      reason: `libatomic-runtime.json not found in ${root}`,
    })
    expect(second.transport).toEqual({ requested: "cli", active: "cli" })
    expect(second.pid).not.toBe(first.pid)
    expect(third).toMatchObject({ running: true, pid: second.pid })
    expect((await backends[2]?.scope(repo))?.view).toBe("main")
  } finally {
    for (const backend of backends) await backend.close({ timeoutMs: 250 })
    if (existsSync(paths.owner)) {
      const lastExit = daemonExit()
      await raw.request("omo/retire", {})
      const [socket] = await lastExit
      socket.destroy()
    }
    exitListener.close()
    raw.close()
    rmSync(root, { recursive: true, force: true })
  }
})
test("given an unknown transport argument when the daemon CLI starts then it refuses before touching the repository", async () => {
  await expect(
    runAtomicBrokerCli(["daemon", "--repository=/missing/repository", "--transport=grpc"], {}),
  ).rejects.toThrow("Unknown broker transport")
})
test("given custom sandboxRoot and profile when connecting then broker paths isolate cleanly and sandbox checkout resolves", async () => {
  const { root, home, repo, paths, exitListener, daemonExit } = await daemonFixture()
  const sandboxRoot = join(root, "sandboxes")
  mkdirSync(sandboxRoot, { mode: 0o700 })
  const binaryPath = join(root, "atomic")
  const env = { HOME: home, PATH: process.env.PATH ?? "", TMPDIR: root, OMO_ATOMIC_BROKER_DIR: join(root, "b") }
  const customPaths = await brokerPaths({
    repository: repo,
    binaryPath,
    sandboxRoot,
    profile: "work",
    environment: env,
  })
  const otherProfilePaths = await brokerPaths({
    repository: repo,
    binaryPath,
    sandboxRoot,
    profile: "personal",
    environment: env,
  })
  expect(customPaths.key).not.toBe(paths.key)
  expect(customPaths.key).not.toBe(otherProfilePaths.key)
  if (process.platform === "win32") {
    exitListener.close()
    rmSync(root, { recursive: true, force: true })
    return
  }

  const address = exitListener.address()
  if (!address || typeof address === "string") throw new Error("missing exit listener")
  const customSettings = OmoAtomicSettingsSchema.parse({
    enabled: true,
    binary_path: binaryPath,
    isolation: { enabled: true, sandbox_root: sandboxRoot },
  })
  const raw = createBrokerConnection(customPaths, async () => {})
  let backend: Awaited<ReturnType<typeof connectAtomicBackend>> | undefined
  try {
    backend = await connectAtomicBackend({
      cwd: repo,
      environment: env,
      profile: "work",
      daemonEnvironment: { OMO_PROFILE: "work", OMO_CONFIG_HOME: join(root, "cfg"), SECRET_IGNORED: "nope" },
      policy: { settings: customSettings, authorized: true },
      platform: process.platform,
      spawn: spawnAtomicProcess,
      daemon: {
        executable: process.execPath,
        args: [join(import.meta.dirname, "../__fixtures__/cli-child.ts"), String(address.port), "daemon"],
      },
    })
    expect(backend.mode).toBe("broker")
    expect(backend.probe.kind).toBe("ready")
    const scope = await backend.scope(repo)
    expect(scope.repository).toBe(repo)
  } finally {
    await backend?.close({ timeoutMs: 250 })
    if (existsSync(customPaths.owner)) {
      const exited = daemonExit()
      await raw.request("omo/retire", {})
      const [socket] = await exited
      socket.destroy()
    }
    exitListener.close()
    raw.close()
    rmSync(root, { recursive: true, force: true })
  }
})
test("given direct mode in a sandbox checkout when stopping recording then recordingLock checks the canonical repository", async () => {
  const { workspaceFixture } = await import("../../../atomic-core/src/workspace-test-fixture")
  const fixture = await workspaceFixture()
  const binaryPath = join(fixture.temp, "atomic")
  writeFileSync(binaryPath, "#!/bin/sh\nexit 0\n", { mode: 0o700 })
  mkdirSync(join(fixture.repository, ".atomic"), { recursive: true })
  let backend: Awaited<ReturnType<typeof connectAtomicBackend>> | undefined
  try {
    const { descriptor } = await fixture.prepare()
    backend = await connectAtomicBackend({
      cwd: descriptor.sandbox_dir,
      brokerDirectory: join(fixture.temp, "b"),
      readyTimeoutMs: 100,
      environment: { HOME: fixture.home, PATH: process.env.PATH ?? "" },
      policy: {
        settings: OmoAtomicSettingsSchema.parse({
          enabled: true,
          binary_path: binaryPath,
          recording: { enabled: true },
        }),
        authorized: true,
      },
      platform: "darwin",
      spawn: async ({ args, cwd }) => {
        if (args[0] === "--version" || args[0] === "version")
          return { kind: "exited", exitCode: 0, stdout: "atomic 0.22.1\n", stderr: "" }
        if (args[0] === "status") {
          return {
            kind: "exited",
            exitCode: 0,
            stdout: JSON.stringify({
              schema_version: 1,
              repository_root: descriptor.sandbox_dir,
              view: descriptor.view,
              state: descriptor.base_state,
              clean: false,
              needs_reindex: false,
              stale_index_count: 0,
              entries: [{ path: "ghost.txt", status: "deleted", code: "D", details: null }],
            }),
            stderr: "",
          }
        }
        if (args[0] === "identity")
          return { kind: "exited", exitCode: 0, stdout: "Current identity: local\n", stderr: "" }
        if (args[0] === "agent" && args[1] === "status") {
          return {
            kind: "exited",
            exitCode: 0,
            stdout: readFileSync(
              join(import.meta.dirname, "../../../atomic-core/src/__fixtures__/0.22.1/agent-status-session-json.txt"),
              "utf8",
            ),
            stderr: "",
          }
        }
        if (args[0] === "log") return { kind: "exited", exitCode: 0, stdout: JSON.stringify([]), stderr: "" }
        return { kind: "exited", exitCode: 0, stdout: JSON.stringify({ cwd }), stderr: "" }
      },
      daemon: { executable: process.execPath, args: ["-e", "process.exit(1)"] },
    })
    expect(backend.mode).toBe("direct")
    expect(backend.probe.kind).toBe("ready")
    if (!backend.recording) throw new Error("missing local recording port")
    const session = {
      cwd: descriptor.sandbox_dir,
      repository: descriptor.repository_root,
      checkout: descriptor.sandbox_dir,
      generation: 1,
      sessionId: "direct-sandbox-test",
      owner: "omo",
      agent: "opencode",
      timeoutMs: 200,
    } as const
    await backend.recording.record(session, {
      agent: "opencode",
      verb: "session-start",
      payload: { session_id: session.sessionId },
    })
    await backend.recording.record(session, {
      agent: "opencode",
      verb: "user-prompt",
      turnId: "t1",
      payload: { session_id: session.sessionId, prompt: "hello" },
    })
    await backend.recording.record(session, {
      agent: "opencode",
      verb: "stop",
      turnId: "t1",
      payload: { session_id: session.sessionId, turn_number: 1 },
    })
    const settled = await backend.recording.flush(session, { timeoutMs: 5000 })
    expect(settled.blocked).toBe(true)
    expect(settled.failure).toBe("promotion_conflict")
  } finally {
    await backend?.close({ timeoutMs: 250 })
    await fixture.dispose()
  }
})
test("given an initial connect signal that aborts after connection completes when the daemon restarts then later requests still reconnect", async () => {
  if (process.platform === "win32") return
  // given
  const { root, repo, paths, exitListener, daemonExit } = await daemonFixture()
  const raw = createBrokerConnection(paths, async () => {})
  const address = exitListener.address()
  if (!address || typeof address === "string") throw new Error("missing exit listener")
  const startupController = new AbortController()
  const environment = {
    HOME: join(root, "h"),
    PATH: process.env.PATH ?? "",
    TMPDIR: root,
    OMO_ATOMIC_BROKER_DIR: join(root, "b"),
  }
  const binaryPath = join(root, "atomic")
  let backend: Awaited<ReturnType<typeof connectAtomicBackend>> | undefined
  try {
    const firstExit = daemonExit()
    backend = await connectAtomicBackend({
      cwd: repo,
      environment,
      signal: startupController.signal,
      policy: { settings: { ...settings, binary_path: binaryPath }, authorized: true },
      platform: process.platform,
      spawn: spawnAtomicProcess,
      daemon: {
        executable: process.execPath,
        args: [join(import.meta.dirname, "../__fixtures__/cli-child.ts"), String(address.port), "daemon"],
      },
    })
    expect(backend.mode).toBe("broker")
    startupController.abort()
    // when: retire the original daemon and issue a new request after the startup signal aborted
    await raw.request("omo/retire", {})
    const [firstSocket] = await firstExit
    firstSocket.destroy()
    const scope = await backend.scope(repo)
    // then
    expect(scope.view).toBe("main")
  } finally {
    await backend?.close({ timeoutMs: 250 })
    if (existsSync(paths.owner)) {
      const lastExit = daemonExit()
      await raw.request("omo/retire", {})
      const [socket] = await lastExit
      socket.destroy()
    }
    exitListener.close()
    raw.close()
    rmSync(root, { recursive: true, force: true })
  }
})
test("given a verified omo-remediate checkout when connecting through connectAtomicBackend then it is accepted and serves the remediation tree", async () => {
  if (process.platform === "win32") return
  // given
  const { createHash } = await import("node:crypto")
  const { root, home, repo, exitListener, daemonExit } = await daemonFixture()
  const sandboxRoot = join(root, "sandboxes")
  const repoKey = createHash("sha256").update(repo).digest("hex")
  const view = "omo-remediate-550e8400-e29b-41d4-a716-446655440000"
  const remediateTree = join(sandboxRoot, repoKey, view, "tree")
  mkdirSync(remediateTree, { recursive: true })
  writeFileSync(join(remediateTree, ".atomic-sandbox"), JSON.stringify({ canonical: repo, view }))
  writeFileSync(join(remediateTree, "case.json"), JSON.stringify({ row: "H", sessionId: "sess", verb: "stop" }))
  const binaryPath = join(root, "atomic")
  const environment = {
    HOME: home,
    PATH: process.env.PATH ?? "",
    TMPDIR: root,
    OMO_ATOMIC_BROKER_DIR: join(root, "b"),
  }
  const customPaths = await brokerPaths({ repository: repo, binaryPath, sandboxRoot, environment })
  const address = exitListener.address()
  if (!address || typeof address === "string") throw new Error("missing exit listener")
  const raw = createBrokerConnection(customPaths, async () => {})
  let backend: Awaited<ReturnType<typeof connectAtomicBackend>> | undefined
  try {
    // when
    backend = await connectAtomicBackend({
      cwd: remediateTree,
      environment,
      policy: {
        settings: OmoAtomicSettingsSchema.parse({
          enabled: true,
          binary_path: binaryPath,
          isolation: { enabled: true, sandbox_root: sandboxRoot },
        }),
        authorized: true,
      },
      platform: process.platform,
      spawn: spawnAtomicProcess,
      daemon: {
        executable: process.execPath,
        args: [join(import.meta.dirname, "../__fixtures__/cli-child.ts"), String(address.port), "daemon"],
      },
    })
    const scope = await backend.scope(remediateTree)

    // then
    expect(backend.mode).toBe("broker")
    expect(backend.probe.kind).toBe("ready")
    if (backend.probe.kind === "ready") expect(backend.probe.repositoryRoot).toBe(repo)
    expect(scope.view).toBe("main")
    expect(scope.cwd).toBe(remediateTree)
  } finally {
    await backend?.close({ timeoutMs: 250 })
    if (existsSync(customPaths.owner)) {
      const exited = daemonExit()
      await raw.request("omo/retire", {})
      const [socket] = await exited
      socket.destroy()
    }
    exitListener.close()
    raw.close()
    rmSync(root, { recursive: true, force: true })
  }
})
test("given an unregistered non-remediation directory outside sandboxRoot when connecting through connectAtomicBackend then it rejects with ownership_mismatch", async () => {
  if (process.platform === "win32") return
  // given
  const { root, home, repo, exitListener } = await daemonFixture()
  const sandboxRoot = join(root, "sandboxes")
  mkdirSync(sandboxRoot, { recursive: true })
  const strayTree = join(root, "outside", "stray-checkout", "tree")
  mkdirSync(strayTree, { recursive: true })
  writeFileSync(join(strayTree, ".atomic-sandbox"), JSON.stringify({ canonical: repo, view: "stray-view" }))
  const binaryPath = join(root, "atomic")
  const environment = {
    HOME: home,
    PATH: process.env.PATH ?? "",
    TMPDIR: root,
    OMO_ATOMIC_BROKER_DIR: join(root, "b"),
  }
  const address = exitListener.address()
  if (!address || typeof address === "string") throw new Error("missing exit listener")
  try {
    // when / then
    await expect(
      connectAtomicBackend({
        cwd: strayTree,
        environment,
        policy: {
          settings: OmoAtomicSettingsSchema.parse({
            enabled: true,
            binary_path: binaryPath,
            isolation: { enabled: true, sandbox_root: sandboxRoot },
          }),
          authorized: true,
        },
        platform: process.platform,
        spawn: spawnAtomicProcess,
        daemon: {
          executable: process.execPath,
          args: [join(import.meta.dirname, "../__fixtures__/cli-child.ts"), String(address.port), "daemon"],
        },
      }),
    ).rejects.toMatchObject({ code: "ownership_mismatch" })
  } finally {
    exitListener.close()
    rmSync(root, { recursive: true, force: true })
  }
})
