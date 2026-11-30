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
import { join } from "node:path"
import { tmpdir } from "node:os"
import { AtomicError } from "@oh-my-opencode/atomic-core"
import { readOrCreateAuthToken } from "@oh-my-opencode/daemon-core"
import { brokerPaths } from "../index"
import { Request } from "../protocol/wire-schema"
import { listenBroker } from "../server/broker-server"
import { createBrokerConnection, ConnectionLost } from "./broker-connection"
import { createBrokerRecordingPort } from "./broker-recording"
import { decodeError, encodeError } from "../protocol/wire-error"
function fixture() {
  const root = realpathSync(mkdtempSync(join(process.platform === "darwin" ? "/tmp" : tmpdir(), "bp-"))),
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
    expect(p.dir.startsWith(input.environment.OMO_ATOMIC_BROKER_DIR + "/")).toBe(true)
    await expect(brokerPaths({ ...input, repository: input.environment.HOME })).rejects.toMatchObject({
      code: "unsafe_path",
    })
    await expect(
      brokerPaths({
        ...input,
        environment: { ...input.environment, OMO_ATOMIC_BROKER_DIR: join(input.repository, "state") },
      }),
    ).rejects.toMatchObject({ code: "unsafe_path" })
    expect(Request.safeParse({ jsonrpc: "2.0", id: 1, method: "other", params: {} }).success).toBe(false)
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
  mkdirSync(join(root, "real"))
  symlinkSync(join(root, "real"), join(root, "link"))
  const physical = join(root, "real", "b")
  const through = (dir: string) =>
    brokerPaths({ ...input, environment: { ...input.environment, OMO_ATOMIC_BROKER_DIR: dir } })
  try {
    // when
    const linked = await through(join(root, "link", "b"))
    const slashed = await through(join(root, "link", "b") + "/")
    // then
    expect(linked.dir.startsWith(physical + "/")).toBe(true)
    expect(slashed.key).toBe(linked.key)
    expect(slashed.dir).toBe(linked.dir)
    symlinkSync(physical, join(root, "leaf"))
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
