import { test, expect } from "bun:test"
import {
  mkdtempSync,
  mkdirSync,
  rmSync,
  realpathSync,
  readFileSync,
  readdirSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { join, sep } from "node:path"
import { tmpdir } from "node:os"
import { AtomicError } from "@oh-my-opencode/atomic-core"
import { readOrCreateAuthToken } from "@oh-my-opencode/daemon-core"
import { brokerPaths } from "../index"
import { Request, Session } from "../protocol/wire-schema"
import { listenBroker } from "../server/broker-server"
import { createBrokerConnection, ConnectionLost, DEFAULT_BROKER_REQUEST_TIMEOUT_MS } from "./broker-connection"
import { createBrokerRecordingPort } from "./broker-recording"
import { decodeError, encodeError } from "../protocol/wire-error"
function fixture() {
  const root = realpathSync.native(mkdtempSync(join(process.platform === "darwin" ? "/tmp" : tmpdir(), "bp-"))),
    home = join(root, "h"),
    repository = join(root, "r")
  mkdirSync(home)
  mkdirSync(repository)
  const input = { repository, environment: { HOME: home, OMO_ATOMIC_BROKER_DIR: join(root, "b") } }
  return { root, input }
}
test("given broker identity inputs when resolving paths then home, binary and identity boundaries do not collide", async () => {
  const { root, input } = fixture()
  try {
    const p = await brokerPaths(input)
    expect((await brokerPaths(input)).key).toBe(p.key)
    expect((await brokerPaths({ ...input, binaryPath: "/bin/atomic" })).key).not.toBe(p.key)
    expect(
      (await brokerPaths({ ...input, environment: { ...input.environment, XDG_CONFIG_HOME: "/other" } })).key,
    ).not.toBe(p.key)
    expect(p.dir.startsWith(input.environment.OMO_ATOMIC_BROKER_DIR + sep)).toBe(true)
    await expect(brokerPaths({ ...input, repository: input.environment.HOME })).rejects.toMatchObject({
      code: "unsafe_path",
    })
    await expect(
      brokerPaths({
        ...input,
        environment: { ...input.environment, OMO_ATOMIC_BROKER_DIR: join(input.repository, "state") },
      }),
    ).rejects.toMatchObject({ code: "unsafe_path" })
    expect(DEFAULT_BROKER_REQUEST_TIMEOUT_MS).toBe(30_000)
    expect(Request.safeParse({ jsonrpc: "2.0", id: 1, method: "other", params: {} }).success).toBe(false)
    expect(
      Session.safeParse({
        ...recordingSession(input.repository),
        sessionAlreadyStarted: true,
      }).success,
    ).toBe(true)
    const e = new AtomicError("operation_indeterminate", {
      operation: "write",
      sideEffectsPossible: true,
      diagnostic: "lost",
    })
    expect(decodeError(encodeError(e))).toMatchObject({
      code: e.code,
      operation: e.operation,
      sideEffectsPossible: true,
      diagnostic: "lost",
    })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
test("given a broker directory reached through a symlinked ancestor or a trailing slash when resolving paths then it is accepted under its physical path", async () => {
  // given
  const { root, input } = fixture()
  const linkType = process.platform === "win32" ? "junction" : undefined
  mkdirSync(join(root, "real"))
  symlinkSync(join(root, "real"), join(root, "link"), linkType)
  const physical = join(root, "real", "b")
  const through = (dir: string) =>
    brokerPaths({ ...input, environment: { ...input.environment, OMO_ATOMIC_BROKER_DIR: dir } })
  try {
    // when
    const linked = await through(join(root, "link", "b"))
    const slashed = await through(join(root, "link", "b") + sep)
    // then
    expect(linked.dir.startsWith(physical + sep)).toBe(true)
    expect(slashed.key).toBe(linked.key)
    expect(slashed.dir).toBe(linked.dir)
    symlinkSync(physical, join(root, "leaf"), linkType)
    await expect(through(join(root, "leaf"))).rejects.toMatchObject({ code: "unsafe_path" })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
test("given multiplexed calls when a request times out then only its controller aborts and the connection stays usable", async () => {
  const { root, input } = fixture()
  const paths = await brokerPaths(input),
    token = readOrCreateAuthToken(paths)
  const began = Promise.withResolvers<void>(),
    cancelled = Promise.withResolvers<void>()
  const server = await listenBroker({
    socket: paths.socket,
    token,
    ping: () => ({ alive: true }),
    retire: () => {},
    async route(r, s) {
      if (r.method === "atomic/exec") {
        began.resolve()
        await new Promise((resolve) =>
          s.addEventListener(
            "abort",
            () => {
              cancelled.resolve()
              resolve(null)
            },
            { once: true },
          ),
        )
      }
      return { ok: true }
    },
  })
  const client = createBrokerConnection(paths, async () => {})
  try {
    const slow = client.request(
      "atomic/exec",
      { cwd: root, command: { args: [], operation: "write", mutation: true } },
      { mutation: true, timeoutMs: 150 },
    )
    const failed = expect(slow).rejects.toMatchObject({ code: "timeout", sideEffectsPossible: true })
    await began.promise
    expect(await client.request("omo/ping", {})).toEqual({ alive: true })
    await failed
    await cancelled.promise
    expect(await client.request("atomic/health", {})).toEqual({ ok: true })
  } finally {
    client.close()
    await server.close()
    rmSync(root, { recursive: true, force: true })
  }
})
test("given a connect still waiting on the daemon when the caller aborts then the request settles at once and the connection still serves others", async () => {
  // given
  const { root, input } = fixture()
  const paths = await brokerPaths(input),
    token = readOrCreateAuthToken(paths)
  const server = await listenBroker({
    socket: paths.socket,
    token,
    ping: () => ({ alive: true }),
    retire: () => {},
    route: async () => ({ ok: true }),
  })
  const gate = Promise.withResolvers<void>(),
    ensuring = Promise.withResolvers<void>()
  const client = createBrokerConnection(paths, async () => {
    ensuring.resolve()
    await gate.promise
  })
  const controller = new AbortController()
  let bound: ReturnType<typeof setTimeout> | undefined
  try {
    const aborted = client.request("omo/ping", {}, { signal: controller.signal }).then(
      () => "resolved",
      (e: unknown) => (e instanceof AtomicError ? e.code : String(e)),
    )
    await ensuring.promise
    // when
    const started = performance.now()
    controller.abort()
    const outcome = await Promise.race([
      aborted,
      new Promise<string>((resolve) => {
        bound = setTimeout(() => resolve("still waiting 500ms after abort"), 500)
      }),
    ])
    // then
    expect(outcome).toBe("cancelled")
    expect(performance.now() - started).toBeLessThan(500)
    gate.resolve()
    expect(await client.request("omo/ping", {})).toEqual({ alive: true })
  } finally {
    clearTimeout(bound)
    gate.resolve()
    client.close()
    await server.close()
    rmSync(root, { recursive: true, force: true })
  }
})
const recordingSession = (root: string) =>
  ({
    sessionId: "s",
    owner: "omo",
    agent: "pi",
    checkout: root,
    repository: root,
    cwd: root,
    generation: 1,
    timeoutMs: 500,
  }) as const
test("given a record that failed while the broker was away when the parent settles then the event is delivered again and settle answers", async () => {
  // given
  const { root } = fixture()
  const sent: string[] = []
  let reachable = false
  const port = createBrokerRecordingPort(
    {
      async request(method, p) {
        if (method === "atomic/record.settle") return true
        sent.push(Reflect.get(p, "eventId"))
        if (!reachable) throw new ConnectionLost("record", false, true)
        return { admission: "queued" }
      },
      close() {},
    },
    join(root, "inbox"),
  )
  try {
    const event = { agent: "pi", verb: "session-start", payload: { session_id: "s" } } as const
    await expect(port.record(recordingSession(root), event, "first")).rejects.toBeInstanceOf(ConnectionLost)
    reachable = true
    // when
    const settled = await port.settleParent?.({ sessionId: "s", cwd: root, untracked: [] })
    // then
    expect(settled).toBe(true)
    expect(sent).toEqual(["first", "first", "first"])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
test("given a broker recording port when settleParent runs then it passes an explicit extended timeoutMs to connection.request", async () => {
  // given
  const { root } = fixture()
  const seenOptions: Array<{ timeoutMs?: number; mutation?: boolean } | undefined> = []
  const makePort = (settleTimeoutMs?: number) =>
    createBrokerRecordingPort(
      {
        async request(method, _params, options) {
          if (method === "atomic/record.settle") {
            seenOptions.push(options)
            return true
          }
          return { admission: "queued" }
        },
        close() {},
      },
      join(root, "inbox"),
      settleTimeoutMs === undefined ? undefined : { settleTimeoutMs },
    )
  try {
    // when
    const defaultSettled = await makePort().settleParent?.({ sessionId: "s", cwd: root, untracked: [] })
    const customSettled = await makePort(45_000).settleParent?.({ sessionId: "s", cwd: root, untracked: [] })
    // then
    expect(defaultSettled).toBe(true)
    expect(customSettled).toBe(true)
    expect(seenOptions).toEqual([
      { mutation: true, timeoutMs: 32_000 },
      { mutation: true, timeoutMs: 47_000 },
    ])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
test("given a broker that never answers when a session keeps recording then its undelivered backlog stays bounded", async () => {
  // given
  const { root } = fixture(),
    inbox = join(root, "inbox")
  const port = createBrokerRecordingPort(
    {
      async request() {
        throw new ConnectionLost("record", false, true)
      },
      close() {},
    },
    inbox,
  )
  const event = { agent: "pi", verb: "user-prompt", turnId: "t", payload: { session_id: "s" } } as const
  try {
    // when
    const outcomes = await Promise.allSettled(
      Array.from({ length: 2001 }, (_, i) => port.record(recordingSession(root), event, `e${i}`)),
    )
    await port.close({ timeoutMs: 250 })
    // then
    expect(outcomes.at(-1)).toEqual({ status: "fulfilled", value: "degraded" })
    const [file] = readdirSync(inbox)
    expect(
      readFileSync(join(inbox, file ?? ""), "utf8")
        .trim()
        .split("\n"),
    ).toHaveLength(2000)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
test("given an unreachable recorder when closing then it spools every unacknowledged id in FIFO order", async () => {
  const { root } = fixture(),
    inbox = join(root, "inbox")
  const ids: string[] = []
  const port = createBrokerRecordingPort(
    {
      async request(_, p) {
        ids.push(Reflect.get(p, "eventId"))
        throw new ConnectionLost("record", true, true)
      },
      close() {},
    },
    inbox,
  )
  const session = {
    sessionId: "s",
    owner: "omo",
    agent: "pi",
    checkout: root,
    repository: root,
    cwd: root,
    generation: 1,
    timeoutMs: 500,
  } as const
  try {
    const a = port.record(session, { agent: "pi", verb: "session-start", payload: { session_id: "s" } }, "first"),
      b = port.record(
        session,
        { agent: "pi", verb: "user-prompt", turnId: "one", payload: { session_id: "s" } },
        "second",
      )
    await Promise.allSettled([a, b])
    await port.close({ timeoutMs: 250 })
    const files = readdirSync(inbox)
    expect(files).toHaveLength(1)
    const records = readFileSync(join(inbox, files[0]), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l))
    expect(records.map((r) => [r.eventId, r.seq])).toEqual([
      ["first", 1],
      ["second", 2],
    ])
    expect(new Set(ids)).toEqual(new Set(["first"]))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
test("given a closed broker connection when request is called then it rejects without invoking ensure", async () => {
  // given
  const { root, input } = fixture()
  const paths = await brokerPaths(input)
  let ensures = 0
  const conn = createBrokerConnection(paths, async () => {
    ensures += 1
  })
  try {
    // when
    conn.close()
    // then
    await expect(conn.request("atomic/scope", { cwd: input.repository })).rejects.toBeInstanceOf(ConnectionLost)
    expect(ensures).toBe(0)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
test("given a permanent ownership_mismatch on a queued record when draining then the failed head is evicted so later events still deliver", async () => {
  // given
  const { root } = fixture(),
    inbox = join(root, "inbox")
  const delivered: string[] = []
  const port = createBrokerRecordingPort(
    {
      async request(method, p) {
        if (method === "atomic/record") {
          const eventId = String(Reflect.get(p, "eventId"))
          if (eventId === "bad") {
            throw new AtomicError("ownership_mismatch", { operation: "record", sideEffectsPossible: false })
          }
          delivered.push(eventId)
          return { admission: "queued", eventId }
        }
        return { lane: "s", pending: 0, blocked: false, abandoned: 0 }
      },
      close() {},
    },
    inbox,
  )
  const session = recordingSession(root)
  try {
    // when
    await expect(
      port.record(session, { agent: "pi", verb: "session-start", payload: { session_id: "s" } }, "bad"),
    ).rejects.toMatchObject({ code: "ownership_mismatch" })
    const second = await port.record(
      session,
      { agent: "pi", verb: "user-prompt", turnId: "t1", payload: { session_id: "s" } },
      "good",
    )
    // then
    expect(second).toBe("queued")
    expect(delivered).toEqual(["good"])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
test("given a broker server with a maxInFlightRequests cap when saturated then excess calls fail cleanly while ping still responds", async () => {
  // given
  const { root, input } = fixture()
  const paths = await brokerPaths(input),
    token = readOrCreateAuthToken(paths)
  const gate = Promise.withResolvers<void>()
  const began = Promise.withResolvers<void>()
  const server = await listenBroker({
    socket: paths.socket,
    token,
    ping: () => ({ ok: true }),
    retire: () => {},
    maxInFlightRequests: 1,
    async route() {
      began.resolve()
      await gate.promise
      return { ok: true }
    },
  })
  const conn = createBrokerConnection(paths, async () => {})
  try {
    // when
    const first = conn.request("atomic/scope", { cwd: input.repository })
    void first.catch(() => {})
    await began.promise
    const excess = conn.request("atomic/scope", { cwd: input.repository })
    void excess.catch(() => {})
    const ping = conn.request("omo/ping", {})
    void ping.catch(() => {})
    // then
    // Await promises directly instead of expect(promise).rejects/.resolves right
    // after a socket data callback: Bun 1.4.4's promise matchers re-enter uv_run
    // synchronously (oven-sh/bun#33261, #40023), stalling Windows named-pipe I/O.
    const excessError = await excess.then(
      () => undefined,
      (error: unknown) => error,
    )
    expect(excessError).toBeInstanceOf(AtomicError)
    expect(excessError).toMatchObject({ code: "broker_unavailable" })
    expect(await ping).toEqual({ ok: true })
    gate.resolve()
    expect(await first).toEqual({ ok: true })
  } finally {
    gate.resolve()
    conn.close()
    await server.close()
    rmSync(root, { recursive: true, force: true })
  }
})
