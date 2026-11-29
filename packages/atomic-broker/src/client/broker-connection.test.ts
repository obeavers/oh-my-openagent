import { test, expect } from "bun:test"
import { mkdtempSync, mkdirSync, rmSync, realpathSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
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
