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
  statusReply,
} from "../__fixtures__/transport-replay"
import { createLibatomicTransport, createNapiTransport } from "./napi-transport"
import {
  boolField,
  lengthDelimitedField,
  readFields,
  readLengthDelimitedField,
  stringField,
  varintField,
} from "./protobuf-wire"

const CALL = { cwd: "/tmp/atomic-fixture/shared-opencode" }
const PLAN = JSON.parse(cliCapture("query-plan-input.json"))
const never = () => new Promise<Uint8Array>(() => {})
const hexFixture = (name: string) => Buffer.from(libatomicCapture(name).trim(), "hex")
const sortById = <T extends { id: string }>(items: readonly T[]): T[] =>
  [...items].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))

async function harness(
  reply: Parameters<typeof fakeLibatomic>[0],
  override?: Parameters<typeof replayCli>[0],
  libOptions?: Parameters<typeof fakeLibatomic>[1],
) {
  const replay = replayCli(override)
  const binding = { executable: "/opt/atomic/bin/atomic", environment: {}, spawn: replay.spawn }
  const version = await readAtomicVersion(binding, CALL)
  const cli = createCliTransport(binding)
  const library = fakeLibatomic(reply, libOptions)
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
    const reply = hexFixture("query-graph-plan-reply.hex")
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

  test("#given the 0.22.1 captured status reply #when status runs in process #then it matches the CLI JSON identically with zero subprocesses", async () => {
    // given
    const printed = JSON.parse(libatomicCapture("status-cli.json"))
    const { client, library, replay } = await harness(
      (_request, method) => {
        if (method === "/atomic.RepositoryQueryService/Status") return hexFixture("status-reply.hex")
        throw new Error(`unexpected method ${method}`)
      },
      undefined,
      { resolveRaw: hexFixture("resolve-repository-reply.hex") },
    )

    // when
    const result = await client.status(CALL)

    // then
    expect(result).toEqual(printed)
    expect(library.calls.map((c) => c.method)).toEqual([
      "/atomic.DaemonService/ResolveRepository",
      "/atomic.RepositoryQueryService/Status",
    ])
    const statusCall = library.calls[1]
    if (statusCall === undefined) throw new Error("expected status call")
    const statusReq = readFields(statusCall.request)
    const optsBytes = readLengthDelimitedField(statusCall.request, 3)
    if (optsBytes === undefined) throw new Error("expected status options field")
    const opts = readFields(optsBytes)
    expect(statusReq[0]?.field).toBe(1)
    expect(opts.map((f) => [f.field, f.value])).toEqual([
      [1, 1],
      [3, 1],
    ])
    expect(replay.requests).toEqual([])
  })

  test("#given the 0.22.1 captured query search, code, callers, and neighbors replies #when run in process #then every response matches the CLI capture", async () => {
    // given
    const searchCli = JSON.parse(libatomicCapture("query-search-cli.json"))
    const codeCli = JSON.parse(libatomicCapture("query-code-cli.json"))
    const callersCli = JSON.parse(libatomicCapture("query-callers-cli.json"))
    const neighborsCli = JSON.parse(libatomicCapture("query-neighbors-cli.json"))
    const { client, library, replay } = await harness((request, method) => {
      if (method !== "/atomic.KnowledgeService/QueryGraph") throw new Error(`unexpected ${method}`)
      const fields = readFields(request)
      if (fields.some((f) => f.field === 4)) return hexFixture("query-search-reply.hex")
      if (fields.some((f) => f.field === 3)) return hexFixture("query-code-reply.hex")
      if (fields.some((f) => f.field === 7)) return hexFixture("query-callers-reply.hex")
      if (fields.some((f) => f.field === 6)) return hexFixture("query-neighbors-reply.hex")
      throw new Error("unexpected QueryGraph shape")
    })

    // when
    const search = await client.querySearch({ ...CALL, query: "greet", limit: 5 })
    const code = await client.queryCode({
      ...CALL,
      pattern: "GREET",
      limit: 10,
      pathFilter: "src/",
      fileType: "ts",
      caseInsensitive: true,
    })
    const callers = await client.queryCallers({ ...CALL, symbol: "greet" })
    const neighbors = await client.queryNeighbors({ ...CALL, nodeId: searchCli[0].id, depth: 1 })

    // then
    expect(search).toEqual(searchCli)
    expect(code).toEqual(codeCli)
    expect(callers).toEqual(callersCli)
    expect(sortById(neighbors.nodes)).toEqual(sortById(neighborsCli.nodes))
    expect(neighbors.edges).toEqual(neighborsCli.edges)
    expect(replay.requests).toEqual([])

    const graphCalls = library.calls.filter((c) => c.method === "/atomic.KnowledgeService/QueryGraph")
    const [searchCall, codeCall, , neighborCall] = graphCalls
    expect(graphCalls).toHaveLength(4)
    if (!searchCall || !codeCall || !neighborCall) throw new Error("expected 4 QueryGraph calls")
    expect(readFields(searchCall.request).find((f) => f.field === 2)?.value).toBe(5)
    const contentBytes = readLengthDelimitedField(codeCall.request, 3)
    if (contentBytes === undefined) throw new Error("expected content query field")
    const contentReq = readFields(contentBytes)
    expect(contentReq.map((f) => [f.field, f.wireType === 2 ? f.value.toString("utf8") : f.value])).toEqual([
      [1, "GREET"],
      [3, "src/"],
      [4, "ts"],
      [6, 1],
      [7, 10],
    ])
    const neighborBytes = readLengthDelimitedField(neighborCall.request, 6)
    if (neighborBytes === undefined) throw new Error("expected neighbor query field")
    const neighborReq = readFields(neighborBytes)
    expect(neighborReq.map((f) => [f.field, f.wireType === 2 ? f.value.toString("utf8") : f.value])).toEqual([
      [1, searchCli[0].id],
      [3, 1],
    ])
  })

  test("#given the 0.22.1 captured vault context and candidates replies #when run in process #then both markdown and candidate payloads match CLI captures identically", async () => {
    // given
    const fullCli = JSON.parse(libatomicCapture("vault-context-cli.json"))
    const candCli = JSON.parse(libatomicCapture("vault-candidates-cli.json"))
    const { client, library, napi, replay } = await harness((request, method) => {
      if (method !== "/atomic.VaultService/GetVaultContext") throw new Error(`unexpected ${method}`)
      const includeBody = readFields(request).find((f) => f.field === 8)?.value
      return includeBody === 0 ? hexFixture("vault-candidates-reply.hex") : hexFixture("vault-context-reply.hex")
    })

    // when
    const full = await client.vaultContext({ ...CALL, query: ["velvet", "wire"], budgetChars: 220 })
    const candStdout = await napi.transport.execute(
      {
        operation: "vault context",
        args: ["vault", "context", "--json", "--candidates-only", "--", "velvet", "wire"],
        mutation: false,
      },
      CALL,
    )

    // then
    expect(full).toEqual(fullCli)
    expect(JSON.parse(candStdout)).toEqual(candCli)
    expect(replay.requests).toEqual([])
    expect(library.calls.filter((c) => c.method === "/atomic.VaultService/GetVaultContext")).toHaveLength(2)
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

  test("#given v0.23 view list, review, log, intent list, and memory list replies #when run in process #then every response matches the CLI JSON contract with zero subprocesses", async () => {
    // given
    const hashA = Buffer.alloc(32, 0x11)
    const hashB = Buffer.alloc(32, 0x22)
    const viewReply = Buffer.concat([
      lengthDelimitedField(
        1,
        Buffer.concat([
          stringField(1, "feat"),
          varintField(2, 1),
          stringField(3, "dev"),
          lengthDelimitedField(4, lengthDelimitedField(1, hashB)),
          varintField(5, 1),
          boolField(6, true),
          varintField(9, 1),
          varintField(10, 3),
        ]),
      ),
      lengthDelimitedField(
        1,
        Buffer.concat([
          stringField(1, "dev"),
          varintField(2, 2),
          lengthDelimitedField(4, lengthDelimitedField(1, hashA)),
          varintField(5, 3),
          boolField(6, false),
          varintField(9, 3),
          varintField(10, 0),
        ]),
      ),
    ])
    const reviewPayload = JSON.stringify({ schema_version: 1, target: { kind: "view", view: "feat" }, findings: [] })
    const reviewReply = lengthDelimitedField(
      1,
      Buffer.concat([stringField(1, "atomic.review.v1"), lengthDelimitedField(2, Buffer.from(reviewPayload, "utf8"))]),
    )
    const logPage1 = Buffer.concat([
      lengthDelimitedField(
        1,
        Buffer.concat([
          lengthDelimitedField(1, lengthDelimitedField(1, hashB)),
          varintField(2, 2),
          lengthDelimitedField(3, lengthDelimitedField(1, hashB)),
          stringField(4, "feat commit"),
          lengthDelimitedField(6, Buffer.concat([stringField(1, "Ada"), stringField(2, "ada@example.com")])),
          lengthDelimitedField(7, Buffer.concat([varintField(1, 1700000000), varintField(2, 123456000)])),
          boolField(10, true),
        ]),
      ),
      lengthDelimitedField(2, Buffer.from("cursor-2")),
    ])
    const logPage2 = lengthDelimitedField(
      1,
      Buffer.concat([
        lengthDelimitedField(1, lengthDelimitedField(1, hashA)),
        varintField(2, 0),
        lengthDelimitedField(3, lengthDelimitedField(1, hashA)),
        stringField(4, "init"),
        lengthDelimitedField(7, Buffer.concat([varintField(1, 1700000000), varintField(2, 0)])),
      ]),
    )
    const intentReply = lengthDelimitedField(
      1,
      Buffer.concat([
        stringField(2, "01intent"),
        stringField(3, "Ship v0.23"),
        varintField(4, 2),
        stringField(11, "feature"),
        stringField(12, "unattested"),
        stringField(13, "unverified"),
        stringField(23, "in-progress"),
      ]),
    )
    const memoryReply = lengthDelimitedField(
      1,
      Buffer.concat([
        stringField(2, "01mem"),
        stringField(12, "unattested"),
        stringField(13, "unverified"),
        stringField(14, "decision"),
        stringField(15, "active"),
        varintField(16, 2),
      ]),
    )
    const { library, napi, replay } = await harness((request, method) => {
      if (method === "/atomic.ViewService/ListViews") return viewReply
      if (method === "/atomic.ReviewService/GenerateReview") return reviewReply
      if (method === "/atomic.RepositoryQueryService/Log") {
        return readLengthDelimitedField(request, 4) === undefined ? logPage1 : logPage2
      }
      if (method === "/atomic.VaultService/ListVaultEntries") {
        const kind = readFields(request).find((f) => f.field === 2)?.value
        return kind === 1 ? intentReply : memoryReply
      }
      throw new Error(`unexpected ${method}`)
    })

    // when
    const views = JSON.parse(
      await napi.transport.execute(
        { operation: "view list", args: ["view", "list", "--json", "--all"], mutation: false },
        CALL,
      ),
    )
    const review = JSON.parse(
      await napi.transport.execute(
        { operation: "review", args: ["review", "--json", "--from=feat", "--to=dev"], mutation: false },
        CALL,
      ),
    )
    const log = JSON.parse(
      await napi.transport.execute(
        {
          operation: "log",
          args: ["log", "--format", "json", "--view=feat", "--path=src/a.ts", "--tags-only"],
          mutation: false,
        },
        CALL,
      ),
    )
    const intents = JSON.parse(
      await napi.transport.execute(
        { operation: "intent list", args: ["intent", "list", "--json"], mutation: false },
        CALL,
      ),
    )
    const memories = JSON.parse(
      await napi.transport.execute(
        { operation: "memory list", args: ["memory", "list", "--json", "--limit=5"], mutation: false },
        CALL,
      ),
    )

    // then
    expect(replay.requests).toEqual([])
    expect(views).toMatchObject({
      schema_version: 1,
      source: "local",
      repository_root: CALL.cwd,
      remote: null,
      current_view: "feat",
    })
    expect(views.views).toMatchObject([
      {
        name: "dev",
        current: false,
        scope: "shared",
        parent: null,
        change_count: 3,
        own_change_count: 3,
        inherited_change_count: 0,
        set_id: null,
      },
      {
        name: "feat",
        current: true,
        scope: "draft",
        parent: "dev",
        change_count: 4,
        own_change_count: 1,
        inherited_change_count: 3,
        set_id: null,
      },
    ])
    expect(review).toEqual(JSON.parse(reviewPayload))
    expect(log).toHaveLength(2)
    expect(log[0]).toMatchObject({
      sequence: 2,
      message: "feat commit",
      authors: [{ name: "Ada", email: "ada@example.com" }],
      timestamp: "2023-11-14T22:13:20.123456+00:00",
      is_tagged: true,
    })
    expect(log[1]).toMatchObject({
      sequence: 0,
      message: "init",
      timestamp: "2023-11-14T22:13:20+00:00",
      is_tagged: false,
    })
    expect("authors" in log[1]).toBe(false)
    expect(intents).toEqual([
      {
        attested: "unattested",
        id: "01intent",
        kind: "feature",
        status: "in-progress",
        title: "Ship v0.23",
        verifies: "unverified",
      },
    ])
    expect(memories).toEqual([
      { about: 2, attested: "unattested", id: "01mem", kind: "decision", status: "active", verifies: "unverified" },
    ])
    const reviewCall = library.calls.find((c) => c.method === "/atomic.ReviewService/GenerateReview")
    expect(readLengthDelimitedField(reviewCall?.request ?? Buffer.alloc(0), 6)?.toString()).toBe("feat")
    expect(readLengthDelimitedField(reviewCall?.request ?? Buffer.alloc(0), 7)?.toString()).toBe("dev")
  })

  test("#given operations libatomic cannot answer with CLI parity #when they run through the napi transport #then the CLI answers them unchanged", async () => {
    // given
    const { cli, client, library, napi, planCommand } = await harness(() => planReply(cliCapture("query-plan.json")))

    // when
    const entities = await client.queryEntities({ ...CALL, filePath: "src/greet.ts" })
    const flaggedPlan = await napi.transport.execute(
      { ...planCommand, args: [...planCommand.args, "--view=dev"] },
      CALL,
    )
    const zeroLimit = await napi.transport.execute(
      { operation: "query search", args: ["query", "search", "--json", "--limit=0", "--", "greet"], mutation: false },
      CALL,
    )

    // then
    expect(entities).toEqual(await cli.queryEntities({ ...CALL, filePath: "src/greet.ts" }))
    expect(flaggedPlan).toBe(cliCapture("query-plan.json"))
    expect(zeroLimit).toBe(cliCapture("query-search-json.txt"))
    expect(library.calls).toEqual([])
  })
})

describe("napi transport failures", () => {
  test("#given the in-process transport alone #when an unsupported operation or unrecognized flag is asked #then it refuses instead of guessing", async () => {
    // given
    const { library } = await harness(() => planReply(cliCapture("query-plan.json")))
    const inProcess = createLibatomicTransport(library.addon)

    // when
    const entities = inProcess.execute(
      { operation: "query entities", args: ["query", "entities", "--json", "--", "src/a.ts"], mutation: false },
      CALL,
    )
    const sessionShow = inProcess.execute(
      { operation: "session show", args: ["session", "show", "--json", "--", "s1"], mutation: false },
      CALL,
    )
    const triage = inProcess.execute(
      { operation: "triage candidates", args: ["triage", "candidates", "--json"], mutation: false },
      CALL,
    )
    const remoteViews = inProcess.execute(
      { operation: "view list", args: ["view", "list", "--json", "--remote=origin"], mutation: false },
      CALL,
    )
    const halfRangeReview = inProcess.execute(
      { operation: "review", args: ["review", "--json", "--from=feat"], mutation: false },
      CALL,
    )
    const findingsReview = inProcess.execute(
      { operation: "review", args: ["review", "--json", "--view=feat", "--findings"], mutation: false },
      CALL,
    )
    const reverseLog = inProcess.execute(
      { operation: "log", args: ["log", "--format", "json", "--reverse"], mutation: false },
      CALL,
    )
    const acceptedCodes = inProcess.execute(
      { operation: "status", args: ["status", "--json"], mutation: false, acceptedExitCodes: [0, 2] },
      CALL,
    )
    const badStatusArgs = inProcess.execute({ operation: "status", args: ["status", "--short"], mutation: false }, CALL)

    // then
    for (const outcome of [
      entities,
      sessionShow,
      triage,
      remoteViews,
      halfRangeReview,
      findingsReview,
      reverseLog,
      acceptedCodes,
      badStatusArgs,
    ]) {
      await expect(outcome).rejects.toMatchObject({ code: "unsupported_capability", sideEffectsPossible: false })
    }
    expect(library.calls).toEqual([])
  })

  test("#given libatomic returns an unknown status enum #when status runs #then the CLI answers and the failure counts toward demotion", async () => {
    // given
    const unknownEntry = lengthDelimitedField(3, Buffer.concat([stringField(1, "a.ts"), varintField(2, 99)]))
    const badStatus = Buffer.concat([
      stringField(1, "dev"),
      lengthDelimitedField(2, lengthDelimitedField(1, Buffer.alloc(32, 1))),
      unknownEntry,
    ])
    const { cli, client, napi, replay } = await harness(() => badStatus)
    const expected = await cli.status(CALL)
    replay.requests.length = 0

    // when
    const actual = await client.status(CALL)

    // then
    expect(actual).toEqual(expected)
    expect(replay.requests).toHaveLength(1)
    expect(napi.demotion()).toBeUndefined()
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

  test("#given the in-process transport alone never answers #when the command budget of 1 ms ends #then it times out", async () => {
    // given
    const { library, planCommand } = await harness(never)
    const inProcess = createLibatomicTransport(library.addon)

    // when
    const outcome = inProcess.execute({ ...planCommand, timeoutMs: 1 }, CALL)

    // then
    await expect(outcome).rejects.toMatchObject({ code: "timeout", sideEffectsPossible: false })
  })

  test("#given libatomic times out #when query plan runs #then failures 1 and 2 fall back to CLI and failure 3 demotes subsequent calls directly to CLI", async () => {
    // given
    const { napi, planCommand, library, replay } = await harness(never)
    const expected = cliCapture("query-plan.json")
    const timedPlan = { ...planCommand, timeoutMs: 1 }

    // when
    const first = await napi.transport.execute(timedPlan, CALL)
    const demotedAfterFirst = napi.demotion()
    const second = await napi.transport.execute(timedPlan, CALL)
    const demotedAfterSecond = napi.demotion()
    const third = await napi.transport.execute(timedPlan, CALL)
    const callsAtDemotion = library.calls.length
    const fourth = await napi.transport.execute(timedPlan, CALL)

    // then
    expect([first, second, third, fourth]).toEqual([expected, expected, expected, expected])
    expect(demotedAfterFirst).toBeUndefined()
    expect(demotedAfterSecond).toBeUndefined()
    expect(napi.demotion()).toContain("in-process query plan failed 3 times in a row")
    expect(replay.requests).toHaveLength(4)
    expect(callsAtDemotion).toBe(6)
    expect(library.calls).toHaveLength(6)
  })

  test("#given libatomic times out and the CLI rejects with not_repository #when query plan runs #then the CLI error propagates without demoting libatomic", async () => {
    // given
    const notRepo = exited("", 3, cliCapture("not-repository.stderr.txt"))
    const { napi, planCommand, replay } = await harness(never, (request) =>
      request.args[0] === "query" ? notRepo : undefined,
    )

    // when / then
    await expect(napi.transport.execute({ ...planCommand, timeoutMs: 1 }, CALL)).rejects.toMatchObject({
      code: "not_repository",
    })
    expect(replay.requests).toHaveLength(1)
    expect(napi.demotion()).toBeUndefined()
  })

  test("#given libatomic never answers #when the caller aborts #then the call is cancelled without calling the CLI", async () => {
    // given
    const { napi, planCommand, replay } = await harness(never)
    const abort = new AbortController()

    // when
    const outcome = napi.transport.execute(planCommand, { ...CALL, signal: abort.signal })
    abort.abort()

    // then
    await expect(outcome).rejects.toMatchObject({ code: "cancelled" })
    await expect(napi.transport.execute(planCommand, { ...CALL, signal: abort.signal })).rejects.toMatchObject({
      code: "cancelled",
    })
    expect(replay.requests).toEqual([])
    expect(napi.demotion()).toBeUndefined()
  })

  test("#given vault context with empty reply #when decoded in process #then markdown is empty and schema matches", async () => {
    // given
    const { client, replay } = await harness((_req, method) => {
      if (method === "/atomic.VaultService/GetVaultContext") return Buffer.alloc(0)
      if (method === "/atomic.RepositoryQueryService/Status") return statusReply(cliCapture("status-json.txt"))
      return Buffer.concat([boolField(1, true)])
    })

    // when
    const result = await client.vaultContext({ ...CALL, intentId: "urn:atomic:intent:1", files: ["src/a.ts"] })

    // then
    expect(result).toEqual({
      context_markdown: "",
      memories: [],
      retrieval: {
        budget_chars: 8000,
        files: ["src/a.ts"],
        intent: "urn:atomic:intent:1",
        limit: 5,
        query: [],
        ranker_version: "vault-context-v2",
      },
      schema_version: 1,
    })
    expect(replay.requests).toEqual([])
  })
})
