import { describe, expect, test } from "bun:test"
import type { AtomicTransport, AtomicTransportCommand } from "@oh-my-opencode/atomic-core"
import { createCheckoutGate } from "./checkout-gate"
import { createExecHandler } from "./exec-handler"

const SANDBOX_OPEN_COMMAND: AtomicTransportCommand = {
  operation: "sandbox open",
  args: ["sandbox", "open", "--no-color", "--ttl=60", "--", "feat"],
  mutation: true,
}

describe("exec handler sandbox open routing", () => {
  test("#given a broker on cli with no reactor available #when sandbox open is executed #then it fails closed without running the cli transport", async () => {
    // given
    const cliCalls: string[] = []
    let scopeDropped = 0
    const cli: AtomicTransport = {
      kind: "cli",
      async execute(command) {
        cliCalls.push(command.operation)
        return "dead-grant"
      },
    }
    const exec = createExecHandler({
      transport: cli,
      resolveReactor: async () => undefined,
      gate: createCheckoutGate(),
      dropScope: () => {
        scopeDropped += 1
      },
      dropContext: () => {},
      dropProbe: () => {},
    })
    const signal = new AbortController().signal

    // when / then
    await expect(exec(SANDBOX_OPEN_COMMAND, "/repo", "/repo", signal)).rejects.toMatchObject({
      code: "unsupported_capability",
      operation: "sandbox open",
      message: "Remote sandbox grants require an active Atomic reactor service.",
      sideEffectsPossible: false,
    })
    await expect(
      exec({ operation: "custom", args: ["sandbox", "open", "--", "feat"], mutation: true }, "/repo", "/repo", signal),
    ).rejects.toMatchObject({
      code: "unsupported_capability",
      operation: "sandbox open",
      sideEffectsPossible: false,
    })
    expect(cliCalls).toEqual([])
    expect(scopeDropped).toBe(0)
  })

  test("#given a broker on napi with no reactor resolver #when sandbox open is executed #then it fails closed without running napi", async () => {
    // given
    const napiCalls: string[] = []
    const napi: AtomicTransport = {
      kind: "napi",
      async execute(command) {
        napiCalls.push(command.operation)
        return "dead-grant"
      },
    }
    const exec = createExecHandler({
      transport: napi,
      gate: createCheckoutGate(),
      dropScope: () => {},
      dropContext: () => {},
      dropProbe: () => {},
    })

    // when / then
    await expect(exec(SANDBOX_OPEN_COMMAND, "/repo", "/repo", new AbortController().signal)).rejects.toMatchObject({
      code: "unsupported_capability",
      operation: "sandbox open",
      sideEffectsPossible: false,
    })
    expect(napiCalls).toEqual([])
  })

  test("#given a broker on reactor #when sandbox open is executed #then it runs through the reactor transport", async () => {
    // given
    const reactorCalls: string[] = []
    const droppedCheckouts: string[] = []
    const reactor: AtomicTransport = {
      kind: "reactor",
      async execute(command) {
        reactorCalls.push(command.operation)
        return "reactor-grant"
      },
    }
    const exec = createExecHandler({
      transport: reactor,
      gate: createCheckoutGate(),
      dropScope: (checkout) => droppedCheckouts.push(checkout),
      dropContext: () => {},
      dropProbe: () => {},
    })

    // when
    const result = await exec(SANDBOX_OPEN_COMMAND, "/repo", "/repo", new AbortController().signal)

    // then
    expect(result).toEqual({ stdout: "reactor-grant" })
    expect(reactorCalls).toEqual(["sandbox open"])
    expect(droppedCheckouts).toEqual(["/repo"])
  })

  test("#given a broker on cli with an available reactor service #when sandbox open is executed #then it routes through the resolved reactor transport instead of cli", async () => {
    // given
    const cliCalls: string[] = []
    const reactorCalls: string[] = []
    const resolvedCwds: string[] = []
    const cli: AtomicTransport = {
      kind: "cli",
      async execute(command) {
        cliCalls.push(command.operation)
        return "cli-grant"
      },
    }
    const reactor: AtomicTransport = {
      kind: "reactor",
      async execute(command) {
        reactorCalls.push(command.operation)
        return "resolved-reactor-grant"
      },
    }
    const exec = createExecHandler({
      transport: cli,
      resolveReactor: async (cwd) => {
        resolvedCwds.push(cwd)
        return reactor
      },
      gate: createCheckoutGate(),
      dropScope: () => {},
      dropContext: () => {},
      dropProbe: () => {},
    })

    // when
    const result = await exec(SANDBOX_OPEN_COMMAND, "/repo/sub", "/repo", new AbortController().signal)

    // then
    expect(result).toEqual({ stdout: "resolved-reactor-grant" })
    expect(resolvedCwds).toEqual(["/repo/sub"])
    expect(reactorCalls).toEqual(["sandbox open"])
    expect(cliCalls).toEqual([])
  })

  test("#given a broker on cli #when normal non-sandbox-open commands run #then they use the active transport without probing for reactor", async () => {
    // given
    const cliCalls: string[] = []
    let reactorLookups = 0
    const cli: AtomicTransport = {
      kind: "cli",
      async execute(command) {
        cliCalls.push(command.operation)
        return `ok:${command.operation}`
      },
    }
    const exec = createExecHandler({
      transport: cli,
      resolveReactor: async () => {
        reactorLookups += 1
        return undefined
      },
      gate: createCheckoutGate(),
      dropScope: () => {},
      dropContext: () => {},
      dropProbe: () => {},
    })
    const signal = new AbortController().signal

    // when
    const status = await exec(
      { operation: "status", args: ["status", "--json"], mutation: false },
      "/repo",
      "/repo",
      signal,
    )
    const materialize = await exec(
      { operation: "sandbox materialize", args: ["sandbox", "materialize", "--no-color"], mutation: true },
      "/repo",
      "/repo",
      signal,
    )

    // then
    expect(status).toEqual({ stdout: "ok:status" })
    expect(materialize).toEqual({ stdout: "ok:sandbox materialize" })
    expect(cliCalls).toEqual(["status", "sandbox materialize"])
    expect(reactorLookups).toBe(0)
  })
})
