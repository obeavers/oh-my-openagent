import { test, expect } from "bun:test"
import { spawn, type ChildProcess } from "node:child_process"
import { once } from "node:events"
import { createServer, type Socket } from "node:net"
import { mkdtempSync, realpathSync, writeFileSync, readFileSync, mkdirSync, rmSync, readdirSync, watch } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { createAtomicRecordingGuard, type AtomicRecordingEvent } from "@oh-my-opencode/atomic-core"
import { brokerPaths } from "../protocol/broker-paths"
import { createBrokerConnection } from "../client/broker-connection"
import { Receipt, Health, Probe, Scope } from "../protocol/wire-schema"
import { JournalLine } from "./journal-replay"
const fixture = join(import.meta.dirname, "../__fixtures__"),
  sessionId = "gate-g12-1-s01",
  runId = "7c522c1e-fe5c-4313-96b5-2311d8d02c9d"
const lines = (path: string) =>
  readFileSync(path, "utf8")
    .trimEnd()
    .split("\n")
    .map((s) => JournalLine.parse(JSON.parse(s)))
function observe(path: string, test: () => boolean) {
  const stop = new AbortController()
  return {
    close: () => stop.abort(),
    promise: new Promise<void>((resolve, reject) => {
      const watcher = watch(path, () => {
        if (test()) {
          finish()
          resolve()
        }
      })
      const timer = setTimeout(() => {
        finish()
        reject(new Error("Timed out waiting for durable child pid"))
      }, 10000)
      function finish() {
        clearTimeout(timer)
        watcher.close()
      }
      stop.signal.addEventListener(
        "abort",
        () => {
          finish()
          resolve()
        },
        { once: true },
      )
      if (test()) {
        finish()
        resolve()
      }
    }),
  }
}
for (const row of ["A", "B", "C", "D", "E", "F", "G", "H"])
  test(`given crash row ${row} when the daemon is killed then the next owner reconciles without duplicate dispatch`, async () => {
    if (process.platform === "win32") return
    const root = realpathSync.native(mkdtempSync(join(process.platform === "darwin" ? "/tmp" : tmpdir(), "br-"))),
      home = join(root, "h"),
      repo = join(root, "r"),
      binaryPath = join(root, "atomic")
    mkdirSync(home)
    mkdirSync(join(repo, ".atomic"), { recursive: true })
    writeFileSync(binaryPath, `#!/bin/sh\nexec "${process.execPath}" "${fixture}/fake-atomic.mjs" "$@"\n`, {
      mode: 0o700,
    })
    const environment = {
      HOME: home,
      PATH: process.env.PATH ?? "",
      TMPDIR: root,
      OMO_ATOMIC_BROKER_DIR: join(root, "b"),
    }
    const paths = await brokerPaths({ repository: repo, binaryPath, environment })
    const verb = row === "B" ? "after-tool" : "stop"
    const session = {
      sessionId,
      generation: 1,
      agent: "opencode",
      repository: repo,
      cwd: repo,
      checkout: repo,
      owner: "omo",
      timeoutMs: 5000,
      lifecycleRunId: ["D", "E"].includes(row) ? runId : undefined,
    } as const
    let daemon: ChildProcess | undefined,
      held: Socket | undefined,
      hook: number | undefined,
      unlock: (() => void) | undefined
    const server = createServer((s) => {
      held = s
    })
    const connected = once(server, "connection", { signal: AbortSignal.timeout(20000) })
    void connected.catch(() => {})
    const listening = once(server, "listening")
    server.listen(0, "127.0.0.1")
    await listening
    const addr = server.address()
    if (!addr || typeof addr === "string") throw new Error("No readiness port")
    writeFileSync(join(repo, "case.json"), JSON.stringify({ row, verb, port: addr.port, sessionId }))
    async function start() {
      daemon = spawn(process.execPath, [join(fixture, "daemon-child.ts"), repo, binaryPath], {
        env: environment,
        stdio: ["ignore", "ignore", "inherit", "ipc"],
      })
      const started = once(daemon, "message", { signal: AbortSignal.timeout(10000) })
      await Promise.race([
        started,
        once(daemon, "exit").then(([c]) => {
          throw new Error(`Broker exited ${c} before ready`)
        }),
      ])
    }
    const conn = createBrokerConnection(paths, async () => {})
    const record = (verb: AtomicRecordingEvent["verb"], id: string, turnId = "one") =>
      conn.request("atomic/record", {
        session,
        eventId: id,
        event: {
          agent: session.agent,
          verb,
          turnId,
          toolCallId: "tool",
          payload: { session_id: sessionId, cwd: repo, turn_number: 1 },
        },
      })
    const flush = async () =>
      Receipt.parse(
        await conn.request("atomic/record.flush", { sessionId, generation: 1, timeoutMs: 10000 }, { timeoutMs: 12000 }),
      )
    let observer: ReturnType<typeof observe> | undefined
    try {
      await start()
      expect(Probe.parse(await conn.request("atomic/probe", { cwd: repo })).kind).toBe("ready")
      expect(Scope.parse(await conn.request("atomic/scope", { cwd: repo })).view).toBe("main")
      await record("session-start", "start")
      await record("user-prompt", "prompt")
      await flush()
      if (row === "H") {
        const guard = await createAtomicRecordingGuard({ home, repository: repo })
        unlock = await guard.recordingLock({ checkout: repo, timeoutMs: 5000, signal: AbortSignal.timeout(5000) })
      } else {
        observer = observe(paths.journal, () =>
          lines(paths.journal).some((l) => l.kind === "spawned" && l.id === "target"),
        )
        void observer.promise.catch(() => {})
      }
      await record(verb, "target")
      if (row !== "H") {
        await connected
        if (!lines(paths.journal).some((l) => l.kind === "spawned" && l.id === "target")) await observer?.promise
        hook = Number(readFileSync(join(repo, "started"), "utf8"))
      }
      if (row === "G") await record("session-end", "end")
      if (row === "E") {
        await record("user-prompt", "next", "two")
        await record("before-tool", "next-tool", "two")
      }
      if (!daemon) throw new Error("No daemon")
      const died = once(daemon, "exit", { signal: AbortSignal.timeout(5000) })
      daemon.kill("SIGKILL")
      if (hook && row !== "F") {
        process.kill(hook, "SIGKILL")
        hook = undefined
      }
      await died
      daemon = undefined
      unlock?.()
      unlock = undefined
      const before = lines(paths.journal).filter((l) => "id" in l && l.id === "target")
      expect(before.map((l) => l.kind)).toEqual(row === "H" ? ["queued"] : ["queued", "in_flight", "spawned"])
      if (row === "A") writeFileSync(join(repo, "landed"), "1")
      await start()
      if (row === "F") {
        held?.write("release")
        hook = undefined
      }
      const receipt = await flush()
      expect(receipt.pending).toBe(0)
      const after = lines(paths.journal).filter((l) => "id" in l && l.id === "target")
      const terminal = after.filter((l) => l.kind === "abandoned" || l.kind === "acknowledged")
      expect(terminal).toHaveLength(1)
      expect(terminal[0]?.kind).toBe(row === "E" ? "abandoned" : "acknowledged")
      const calls = readFileSync(join(repo, "invocations.ndjson"), "utf8")
        .trim()
        .split("\n")
        .map((s) => JSON.parse(s).args as string[])
      const hooks = calls.filter((a) => a[1] === "hooks").map((a) => a[3])
      expect(hooks.filter((v) => v === verb)).toHaveLength(["A", "F", "H"].includes(row) ? 1 : row === "E" ? 3 : 2)
      if (row === "G") expect(hooks.at(-1)).toBe("session-end")
      if (row === "E") {
        expect(calls.filter((a) => a[2] === "abandon")).toHaveLength(1)
        expect(hooks.slice(-2)).toEqual(["user-prompt", "before-tool"])
      }
      if (row === "D") expect(calls.filter((a) => a[2] === "resume")).toHaveLength(1)
      if (row === "C") expect(calls.filter((a) => a[1] === "repair")).toHaveLength(1)
      Health.parse(await conn.request("atomic/health", {}))
    } finally {
      observer?.close()
      unlock?.()
      conn.close()
      if (hook) {
        try {
          process.kill(hook, "SIGKILL")
        } catch (e) {
          if (!(e instanceof Error && "code" in e && e.code === "ESRCH")) throw e
        }
      }
      held?.destroy()
      server.close()
      if (daemon && daemon.exitCode === null && daemon.signalCode === null) {
        const end = once(daemon, "exit", { signal: AbortSignal.timeout(5000) })
        daemon.kill("SIGTERM")
        await end
      }
      rmSync(root, { recursive: true, force: true })
    }
  })
test("given corrupt, empty, and deleted-sandbox inbox files when the daemon starts then bad files are quarantined and valid events still recover", async () => {
  if (process.platform === "win32") return
  const root = realpathSync.native(mkdtempSync(join(process.platform === "darwin" ? "/tmp" : tmpdir(), "bi-"))),
    home = join(root, "h"),
    repo = join(root, "r"),
    binaryPath = join(root, "atomic")
  mkdirSync(home)
  mkdirSync(join(repo, ".atomic"), { recursive: true })
  writeFileSync(binaryPath, `#!/bin/sh\nexec "${process.execPath}" "${fixture}/fake-atomic.mjs" "$@"\n`, {
    mode: 0o700,
  })
  writeFileSync(join(repo, "case.json"), JSON.stringify({ row: "H", verb: "stop", sessionId }))
  const environment = {
    HOME: home,
    PATH: process.env.PATH ?? "",
    TMPDIR: root,
    OMO_ATOMIC_BROKER_DIR: join(root, "b"),
  }
  const paths = await brokerPaths({ repository: repo, binaryPath, environment })
  mkdirSync(paths.inbox, { recursive: true, mode: 0o700 })
  writeFileSync(join(paths.inbox, "corrupt.ndjson"), "{not-json\n")
  writeFileSync(join(paths.inbox, "empty.ndjson"), "   \n")
  writeFileSync(
    join(paths.inbox, "stale-sandbox.ndjson"),
    `${JSON.stringify({
      seq: 0,
      eventId: "stale-1",
      session: {
        sessionId: "deleted-sandbox",
        generation: 1,
        agent: "opencode",
        repository: repo,
        cwd: join(root, "missing-sandbox-tree"),
        checkout: join(root, "missing-sandbox-tree"),
        owner: "omo",
        timeoutMs: 5000,
      },
      event: { agent: "opencode", verb: "session-start", payload: { session_id: "deleted-sandbox", cwd: repo } },
    })}\n`,
  )
  writeFileSync(
    join(paths.inbox, "valid.ndjson"),
    `${JSON.stringify({
      seq: 0,
      eventId: "valid-1",
      session: {
        sessionId,
        generation: 1,
        agent: "opencode",
        repository: repo,
        cwd: repo,
        checkout: repo,
        owner: "omo",
        timeoutMs: 5000,
      },
      event: { agent: "opencode", verb: "session-start", payload: { session_id: sessionId, cwd: repo } },
    })}\n`,
  )
  const daemon = spawn(process.execPath, [join(fixture, "daemon-child.ts"), repo, binaryPath], {
    env: environment,
    stdio: ["ignore", "ignore", "inherit", "ipc"],
  })
  const conn = createBrokerConnection(paths, async () => {})
  try {
    const started = once(daemon, "message", { signal: AbortSignal.timeout(10000) })
    await Promise.race([
      started,
      once(daemon, "exit").then(([c]) => {
        throw new Error(`Broker exited ${c} before ready`)
      }),
    ])
    const receipt = Receipt.parse(
      await conn.request("atomic/record.flush", { sessionId, generation: 1, timeoutMs: 10000 }, { timeoutMs: 12000 }),
    )
    expect(receipt.pending).toBe(0)
    expect(Health.parse(await conn.request("atomic/health", { sessionId })).healthy).toBe(true)
    expect(readdirSync(paths.inbox).filter((name) => name.endsWith(".ndjson"))).toEqual([])
    expect(readdirSync(join(paths.inbox, "quarantine")).sort()).toEqual([
      "corrupt.ndjson",
      "empty.ndjson",
      "stale-sandbox.ndjson",
    ])
  } finally {
    conn.close()
    if (daemon.exitCode === null && daemon.signalCode === null) {
      const end = once(daemon, "exit", { signal: AbortSignal.timeout(5000) })
      daemon.kill("SIGTERM")
      await end
    }
    rmSync(root, { recursive: true, force: true })
  }
})
