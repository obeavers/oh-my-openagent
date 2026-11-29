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
  const connect = (transport: "cli" | "reactor" | "napi" = "cli") =>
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
}, 15000)
test("given a transport the broker cannot verify when a client connects then the daemon keeps the CLI transport with the reason, and a client asking for another transport restarts it once", async () => {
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
}, 30000)
test("given an unknown transport argument when the daemon CLI starts then it refuses before touching the repository", async () => {
  await expect(
    runAtomicBrokerCli(["daemon", "--repository=/missing/repository", "--transport=grpc"], {}),
  ).rejects.toThrow("Unknown broker transport")
})
