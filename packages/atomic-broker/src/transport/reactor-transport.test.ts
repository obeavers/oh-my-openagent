import { afterEach, describe, expect, test } from "bun:test"
import { mkdirSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:net"
import { once } from "node:events"
import { join } from "node:path"
import {
  AtomicError,
  atomicEnvironment,
  createAtomicClient,
  createCliTransport,
  readAtomicVersion,
  type AtomicClient,
  type AtomicTransport,
} from "@oh-my-opencode/atomic-core"
import { cliCapture, exited, replayCli, temporaryRoot } from "../__fixtures__/transport-replay"
import {
  createReactorCircuitBreaker,
  createReactorTransport,
  locateReactorService,
  reactorEnvironment,
} from "./reactor-transport"

const CALL = { cwd: "/tmp/atomic-fixture/shared-opencode" }
const SERVICE = { ATOMIC_SERVICE: "reactor", ATOMIC_DAEMON_BIN: "/opt/atomic/bin/atomicd" }
const ROUTING_FAILURE =
  "✗ Internal error: reactor service routing failed: failed to start the atomic daemon (atomicd): No such file or directory (os error 2)\n"
const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function root(): string {
  const path = temporaryRoot("reactor-")
  roots.push(path)
  return path
}

async function transports(replay: ReturnType<typeof replayCli>) {
  const binding = { executable: "/opt/atomic/bin/atomic", environment: { HOME: "/home/user" }, spawn: replay.spawn }
  const version = await readAtomicVersion(binding, CALL)
  const clientOf = (transport: AtomicTransport) =>
    createAtomicClient({ executable: binding.executable, version, transport })
  replay.requests.length = 0
  return { cli: clientOf(createCliTransport(binding)), reactor: clientOf(createReactorTransport(binding, SERVICE)) }
}

describe("reactor transport contract", () => {
  test.each([
    ["status", (client: AtomicClient) => client.status(CALL)],
    ["view list", (client: AtomicClient) => client.viewList(CALL)],
    ["agent status", (client: AtomicClient) => client.agentStatus(CALL)],
    [
      "query plan",
      (client: AtomicClient) => client.queryPlan({ ...CALL, plan: JSON.parse(cliCapture("query-plan-input.json")) }),
    ],
  ])(
    "#given the 0.22.1 capture of %s #when run through the cli and the reactor transport #then both answer identically and only the service selector differs",
    async (_operation, run) => {
      // given
      const replay = replayCli()
      const { cli, reactor } = await transports(replay)

      // when
      const local = await run(cli)
      const routed = await run(reactor)

      // then
      const [localRequest, routedRequest] = replay.requests
      expect(routed).toEqual(local)
      expect(localRequest?.environment).toEqual({ HOME: "/home/user" })
      expect(routedRequest).toEqual({ ...localRequest, environment: { HOME: "/home/user", ...SERVICE } })
    },
  )

  test.each([
    ["a directory that is not a repository", exited("", 3, cliCapture("not-repository.stderr.txt")), "not_repository"],
    ["a service that cannot be reached", exited("", 128, ROUTING_FAILURE), "command_failed"],
  ] as const)(
    "#given %s #when status runs through either transport #then both raise the same typed error",
    async (_name, outcome, code) => {
      // given
      const replay = replayCli((request) => (request.args[0] === "status" ? outcome : undefined))
      const { cli, reactor } = await transports(replay)

      // when
      const [local, routed] = await Promise.allSettled([cli.status(CALL), reactor.status(CALL)])

      // then
      expect(local).toMatchObject({ status: "rejected", reason: { code } })
      expect(routed).toMatchObject({ status: "rejected", reason: { code } })
    },
  )
})

describe("reactor service location", () => {
  const search = (base: string, overrides: Partial<Parameters<typeof locateReactorService>[0]> = {}) =>
    locateReactorService({
      service: {},
      pathValue: join(base, "bin"),
      cwd: join(base, "repo"),
      platform: "linux",
      uid: 4242,
      ...overrides,
    })

  function layout(): string {
    const base = root()
    mkdirSync(join(base, "bin"))
    mkdirSync(join(base, "repo", ".atomic"), { recursive: true })
    return base
  }

  test("#given no atomicd and no socket #when located #then it is unavailable and names where it looked", async () => {
    // given
    const base = layout()

    // when
    const service = await search(base)

    // then
    expect(service).toEqual({
      kind: "unavailable",
      reason:
        "atomicd is not installed: ATOMIC_DAEMON_BIN is unset, PATH has no atomicd, and no service socket exists at /tmp/atomic-4242/atomicd/atomicd.sock",
    })
  })

  test("#given atomicd on PATH and a runtime directory #when located #then the service environment pins that binary", async () => {
    // given
    const base = layout()
    writeFileSync(join(base, "bin", "atomicd"), "", { mode: 0o700 })

    // when
    const service = await search(base, { service: { XDG_RUNTIME_DIR: join(base, "run") } })

    // then
    expect(service).toMatchObject({
      kind: "found",
      environment: {
        ATOMIC_SERVICE: "reactor",
        ATOMIC_DAEMON_BIN: join(base, "bin", "atomicd"),
        XDG_RUNTIME_DIR: join(base, "run"),
      },
    })
  })

  test("#given atomicd only inside the repository #when located #then the repository cannot supply the service binary", async () => {
    // given
    const base = layout()
    mkdirSync(join(base, "repo", "tools"))
    writeFileSync(join(base, "repo", "tools", "atomicd"), "", { mode: 0o700 })

    // when
    const service = await search(base, { pathValue: join(base, "repo", "tools") })

    // then
    expect(service.kind).toBe("unavailable")
  })

  test("#given ATOMIC_DAEMON_BIN names a missing file #when located #then it is unavailable even with atomicd on PATH", async () => {
    // given
    const base = layout()
    writeFileSync(join(base, "bin", "atomicd"), "", { mode: 0o700 })
    const configured = join(base, "missing", "atomicd")

    // when
    const service = await search(base, { service: { ATOMIC_DAEMON_BIN: configured } })

    // then
    expect(service).toEqual({
      kind: "unavailable",
      reason: `ATOMIC_DAEMON_BIN=${configured} is not an executable file`,
    })
  })

  test("#given a listening service socket and no binary #when located #then the running service is used", async () => {
    if (process.platform === "win32") return
    // given
    const base = layout()
    const socket = join(base, "atomicd.sock")
    const server = createServer()
    const listening = once(server, "listening")
    server.listen(socket)
    await listening

    try {
      // when
      const service = await search(base, { service: { ATOMIC_DAEMON_SOCKET: socket } })

      // then
      expect(service).toEqual({
        kind: "found",
        environment: { ATOMIC_SERVICE: "reactor", ATOMIC_DAEMON_SOCKET: socket },
        detail: `service socket at ${socket}`,
      })
    } finally {
      const closed = once(server, "close")
      server.close()
      await closed
    }
  })

  test("#given Windows #when located #then the Unix socket service is unavailable", async () => {
    // when
    const service = await search(layout(), { platform: "win32" })

    // then
    expect(service.kind).toBe("unavailable")
  })

  test("#given a host that exports a service selector #when the Atomic child environment is built #then the service location passes and the selector does not", () => {
    // given
    const host = {
      HOME: "/home/user",
      XDG_RUNTIME_DIR: "/run/user/1000",
      ATOMIC_DAEMON_SOCKET: "",
      ATOMIC_DAEMON_BIN: "/opt/atomicd",
      ATOMIC_SERVICE: "reactor",
      ATOMIC_RPC: "1",
      SECRET_TOKEN: "x",
    }

    // when
    const child = atomicEnvironment(host)
    const service = reactorEnvironment(child)

    // then
    expect(child).toEqual({
      HOME: "/home/user",
      XDG_RUNTIME_DIR: "/run/user/1000",
      ATOMIC_DAEMON_SOCKET: "",
      ATOMIC_DAEMON_BIN: "/opt/atomicd",
    })
    expect(service).toEqual({ XDG_RUNTIME_DIR: "/run/user/1000", ATOMIC_DAEMON_BIN: "/opt/atomicd" })
  })

  test("#given an active reactor circuit breaker #when atomicd fails with connection refused #then it falls back to cli and demotes subsequent calls", async () => {
    // given
    let reactorCalls = 0
    let cliCalls = 0
    const reactor: AtomicTransport = {
      kind: "reactor",
      async execute() {
        reactorCalls += 1
        throw new AtomicError("command_failed", {
          operation: "status",
          sideEffectsPossible: false,
          diagnostic: "failed to connect to atomicd.sock: Connection refused",
        })
      },
    }
    const cli: AtomicTransport = {
      kind: "cli",
      async execute() {
        cliCalls += 1
        return "ok"
      },
    }
    const guarded = createReactorCircuitBreaker({ reactor, cli })
    const cmd = { operation: "status", args: ["status", "--json"], mutation: false } as const
    const call = { cwd: "/repo" }
    // when
    const first = await guarded.transport.execute(cmd, call)
    const second = await guarded.transport.execute(cmd, call)
    // then
    expect(first).toBe("ok")
    expect(second).toBe("ok")
    expect(reactorCalls).toBe(1)
    expect(cliCalls).toBe(2)
    expect(guarded.demotion()).toContain("atomicd became unreachable")
  })

  test("#given an active reactor circuit breaker #when a mutation disconnects mid-flight #then it demotes without replaying the mutation", async () => {
    // given
    let reactorCalls = 0
    let cliCalls = 0
    const reactor: AtomicTransport = {
      kind: "reactor",
      async execute() {
        reactorCalls += 1
        throw new AtomicError("command_failed", {
          operation: "record",
          sideEffectsPossible: true,
          diagnostic: "atomicd exited unexpectedly while processing request",
        })
      },
    }
    const cli: AtomicTransport = {
      kind: "cli",
      async execute() {
        cliCalls += 1
        return "ok"
      },
    }
    const guarded = createReactorCircuitBreaker({ reactor, cli })
    const mutationCmd = { operation: "record", args: ["record"], mutation: true } as const
    const readCmd = { operation: "status", args: ["status", "--json"], mutation: false } as const
    const call = { cwd: "/repo" }

    // when / then
    await expect(guarded.transport.execute(mutationCmd, call)).rejects.toMatchObject({ code: "command_failed" })
    expect(reactorCalls).toBe(1)
    expect(cliCalls).toBe(0)
    expect(guarded.demotion()).toContain("atomicd became unreachable")
    expect(await guarded.transport.execute(readCmd, call)).toBe("ok")
    expect(cliCalls).toBe(1)
  })
})
