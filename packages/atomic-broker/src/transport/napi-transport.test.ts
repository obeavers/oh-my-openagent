import { describe, expect, test } from "bun:test"
import {
  createAtomicClient,
  createCliTransport,
  readAtomicVersion,
  type AtomicCommand,
  type AtomicTransport,
} from "@oh-my-opencode/atomic-core"
import {
  cliCapture,
  exited,
  fakeLibatomic,
  libatomicCapture,
  planReply,
  replayCli,
} from "../__fixtures__/transport-replay"
import { createLibatomicTransport, createNapiTransport } from "./napi-transport"
import { readLengthDelimitedField } from "./protobuf-wire"

const CALL = { cwd: "/tmp/atomic-fixture/shared-opencode" }
const PLAN = JSON.parse(cliCapture("query-plan-input.json"))
const never = () => new Promise<Uint8Array>(() => {})

async function harness(reply: Parameters<typeof fakeLibatomic>[0], override?: Parameters<typeof replayCli>[0]) {
  const replay = replayCli(override)
  const binding = { executable: "/opt/atomic/bin/atomic", environment: {}, spawn: replay.spawn }
  const version = await readAtomicVersion(binding, CALL)
  const cli = createCliTransport(binding)
  const library = fakeLibatomic(reply)
  const napi = createNapiTransport({ addon: library.addon, cli })
  const clientOf = (transport: AtomicTransport) =>
    createAtomicClient({ executable: binding.executable, version, transport })
  let planCommand: AtomicCommand | undefined
  const recording: AtomicTransport = {
    kind: "cli",
    execute: async (command) => {
      planCommand = command
      return cliCapture("query-plan.json")
    },
  }
  await clientOf(recording).queryPlan({ ...CALL, plan: PLAN })
  if (planCommand === undefined) throw new Error("the client issued no query plan command")
  replay.requests.length = 0
  return { replay, library, napi, cli: clientOf(cli), client: clientOf(napi.transport), planCommand }
}

describe("napi transport contract", () => {
  test("#given the service reply and the CLI document captured from one 0.22.1 repository #when query plan runs in process #then the client reads the same graph the CLI printed", async () => {
    // given
    const reply = Buffer.from(libatomicCapture("query-graph-plan-reply.hex").trim(), "hex")
    const printed = JSON.parse(libatomicCapture("query-plan-cli.json"))
    const { client, library, replay } = await harness(() => reply)

    // when
    const result = await client.queryPlan({ ...CALL, plan: JSON.parse(libatomicCapture("query-plan-input.json")) })

    // then
    expect(result.nodes).toEqual(printed.nodes)
    expect(result.edges).toEqual(printed.edges)
    expect(result.step_stats.map((step) => [step.step_type, step.result_count])).toEqual(
      printed.step_stats.map((step: { step_type: string; result_count: number }) => [
        step.step_type,
        step.result_count,
      ]),
    )
    expect(library.calls.map((call) => call.method)).toEqual([
      "/atomic.DaemonService/ResolveRepository",
      "/atomic.KnowledgeService/QueryGraph",
    ])
    expect(replay.requests).toEqual([])
  })

  test("#given the 0.22.1 CLI capture of query plan #when it runs through the cli and the napi transport #then both answer identically", async () => {
    // given
    const { cli, client, library } = await harness(() => planReply(cliCapture("query-plan.json")))

    // when
    const printed = await cli.queryPlan({ ...CALL, plan: PLAN })
    const inProcess = await client.queryPlan({ ...CALL, plan: PLAN })

    // then
    expect(inProcess).toEqual(printed)
    const [resolve, query] = library.calls
    expect(readLengthDelimitedField(resolve?.request ?? Buffer.alloc(0), 1)?.toString()).toBe(CALL.cwd)
    expect(readLengthDelimitedField(query?.request ?? Buffer.alloc(0), 1)?.toString()).toBe("repository-ref")
    const plan = readLengthDelimitedField(query?.request ?? Buffer.alloc(0), 9) ?? Buffer.alloc(0)
    expect(JSON.parse(readLengthDelimitedField(plan, 1)?.toString() ?? "null")).toEqual(PLAN)
  })

  test("#given operations libatomic cannot answer with the CLI document #when they run through the napi transport #then the CLI answers them unchanged", async () => {
    // given
    const { cli, client, library, napi, planCommand } = await harness(() => planReply(cliCapture("query-plan.json")))

    // when
    const status = await client.status(CALL)
    const views = await client.viewList(CALL)
    const flagged = await napi.transport.execute({ ...planCommand, args: [...planCommand.args, "--view=dev"] }, CALL)

    // then
    expect(status).toEqual(await cli.status(CALL))
    expect(views).toEqual(await cli.viewList(CALL))
    expect(flagged).toBe(cliCapture("query-plan.json"))
    expect(library.calls).toEqual([])
  })
})

describe("napi transport failures", () => {
  test("#given the in-process transport alone #when an operation other than query plan is asked #then it refuses instead of guessing", async () => {
    // given
    const { library } = await harness(() => planReply(cliCapture("query-plan.json")))
    const inProcess = createLibatomicTransport(library.addon)

    // when
    const outcome = inProcess.execute({ operation: "status", args: [], mutation: false }, CALL)

    // then
    await expect(outcome).rejects.toMatchObject({ code: "unsupported_capability", sideEffectsPossible: false })
    expect(library.calls).toEqual([])
  })

  test("#given libatomic alone fails #when query plan runs #then the CLI answers and the third failure in a row stops in-process use", async () => {
    // given
    const { cli, client, library, napi, replay } = await harness(() => {
      throw new Error("Internal error: handler panicked")
    })
    const printed = await cli.queryPlan({ ...CALL, plan: PLAN })
    replay.requests.length = 0

    // when
    const answers = [
      await client.queryPlan({ ...CALL, plan: PLAN }),
      await client.queryPlan({ ...CALL, plan: PLAN }),
      await client.queryPlan({ ...CALL, plan: PLAN }),
    ]
    const callsWhileTrusted = library.calls.length
    await client.queryPlan({ ...CALL, plan: PLAN })

    // then
    expect(answers).toEqual([printed, printed, printed])
    expect(replay.requests).toHaveLength(4)
    expect(callsWhileTrusted).toBe(6)
    expect(library.calls).toHaveLength(6)
    expect(napi.demotion()).toContain("Internal error: handler panicked")
  })

  test("#given a plan both libatomic and the CLI reject #when it runs repeatedly #then the CLI error surfaces and libatomic stays in use", async () => {
    // given
    const rejected = exited("", 128, "✗ Internal error: atomic:REPOSITORY: Serialization error: Invalid query plan\n")
    const { client, library, napi } = await harness(
      () => {
        throw new Error("Internal error: atomic:REPOSITORY: Serialization error: Invalid query plan")
      },
      (request) => (request.args[0] === "query" ? rejected : undefined),
    )

    // when
    const outcomes = await Promise.allSettled([1, 2, 3, 4].map(() => client.queryPlan({ ...CALL, plan: PLAN })))

    // then
    for (const outcome of outcomes)
      expect(outcome).toMatchObject({ status: "rejected", reason: { code: "command_failed" } })
    expect(napi.demotion()).toBeUndefined()
    expect(library.calls).toHaveLength(8)
  })

  test("#given libatomic never answers #when the command budget of 1 ms ends #then the call times out without asking the CLI", async () => {
    // given
    const { napi, planCommand, replay } = await harness(never)

    // when
    const outcome = napi.transport.execute({ ...planCommand, timeoutMs: 1 }, CALL)

    // then
    await expect(outcome).rejects.toMatchObject({ code: "timeout", sideEffectsPossible: false })
    expect(replay.requests).toEqual([])
  })

  test("#given libatomic never answers #when the caller aborts #then the call is cancelled", async () => {
    // given
    const { napi, planCommand } = await harness(never)
    const abort = new AbortController()

    // when
    const outcome = napi.transport.execute(planCommand, { ...CALL, signal: abort.signal })
    abort.abort()

    // then
    await expect(outcome).rejects.toMatchObject({ code: "cancelled" })
    await expect(napi.transport.execute(planCommand, { ...CALL, signal: abort.signal })).rejects.toMatchObject({
      code: "cancelled",
    })
    expect(napi.demotion()).toBeUndefined()
  })
})
