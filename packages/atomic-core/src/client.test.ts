import { describe, expect, test } from "bun:test"
import lifecycleEnd from "./__fixtures__/0.22.1/lifecycle-end.json"
import { workspaceCommands } from "./client-workspace"

import { createReplaySpawn, exited, readFixture } from "./__fixtures__/replay-spawn"
import { AtomicQueryPlanInputSchema, AtomicSignedProvenanceSchema } from "./contracts"
import { contractsForAtomicVersion } from "./contracts/families"
import { type AtomicClient, type AtomicSpawnOutcome, AtomicError, createAtomicClient } from "./index"

const SUPPORTED = { major: 0, minor: 22, patch: 1, text: "0.22.1" }
const call = { cwd: "/tmp/atomic-fixture/repo" }
const g10Node =
  "urn:atomic:project:ABXO2FN75UDZJI3YWZ3VQ27DSTE7OC4K3UTWY75OJOBHP2XQ4LDQ:file:packages/omo-opencode/src/create-hooks.ts"
const g10Path = "packages/omo-opencode/src/create-hooks.ts"
const g10Change = "IZSEZL4MSG2GY7DSD3HHZOMTTKKVIQXR6I2I2ZCDUJ5CEPYP4FSA"
const g10BlameText: string = JSON.parse(readFixture("blame-stdout.json"))

describe("Atomic 0.22.1 sandbox contracts", () => {
  const sandbox = contractsForAtomicVersion(SUPPORTED)

  test("open preserves the complete pointer needed by the external runner", () => {
    // given
    const stdout = readFixture("sandbox-open.txt")
    // when
    const pointer = sandbox.parseSandboxPointer(stdout)
    // then
    expect(pointer).toEqual(JSON.parse(stdout))
  })

  test("materialize reads the prefixed view receipt", () => {
    // given
    const stdout = readFixture("sandbox-materialize.txt")
    // when
    const receipt = sandbox.parseSandboxMaterialized(stdout)
    // then
    expect(receipt).toEqual({ entries: 2, view: "dev", directory: "/tmp/atomic-qa/materialize" })
  })

  test("stage reads the base, delta and OCI manifest receipt", () => {
    // given
    const stdout = readFixture("sandbox-stage.txt")
    // when
    const receipt = sandbox.parseSandboxStaged(stdout)
    // then
    expect(receipt).toEqual({
      view: "member-b",
      base: "dev",
      directory: "/tmp/atomic-qa/live-layout",
      manifest: "sha256:68710f2745c27f8266fdf4d54e00f0335f4c7d863be96b845664f161f9ab9388",
      base_layer: "sha256:07fbca6335ca6e5e199b8e849758cd98981d3103e9f44b96d0182020767a5604",
      delta_files: 0,
    })
  })
})

function clientReplaying(outcome: AtomicSpawnOutcome, version = SUPPORTED) {
  const replay = createReplaySpawn(() => outcome)
  const client = createAtomicClient({
    executable: "/opt/atomic/bin/atomic",
    spawn: replay.spawn,
    environment: {},
    version,
  })
  return { client, requests: replay.requests }
}

async function rejection(promise: Promise<unknown>): Promise<AtomicError> {
  const error = await promise.then(
    () => undefined,
    (reason: unknown) => reason,
  )
  if (!(error instanceof AtomicError)) throw new Error(`expected an AtomicError, got ${String(error)}`)
  return error
}

test("parses the 0.22.1 multi-session lifecycle receipt without losing change hashes", async () => {
  // given
  const { client } = clientReplaying(exited(JSON.stringify(lifecycleEnd)))
  // when
  const receipt = await client[workspaceCommands].lifecycleEnd({ ...call, run: lifecycleEnd.lifecycle.run_id })
  // then
  expect(receipt.sessions).toHaveLength(2)
  expect(receipt.change_hashes).toEqual(receipt.sessions.flatMap((session) => session.change_hashes))
  expect(receipt.views).toEqual(["receipt-child"])
})

type ReadCase = {
  readonly name: string
  readonly fixture: string
  readonly argv: readonly string[]
  readonly invoke: (client: AtomicClient) => Promise<unknown>
}

const READ_CASES: readonly ReadCase[] = [
  { name: "status", fixture: "status-json.txt", argv: ["status", "--json"], invoke: (c) => c.status(call) },
  {
    name: "status with changes",
    fixture: "status-modified-json.txt",
    argv: ["status", "--json"],
    invoke: (c) => c.status(call),
  },
  { name: "diff", fixture: "diff-json.txt", argv: ["diff", "--json"], invoke: (c) => c.diff(call) },
  {
    name: "log",
    fixture: "log-json.txt",
    argv: ["log", "--format", "json", "--count=20"],
    invoke: (c) => c.log({ ...call, limit: 20 }),
  },
  {
    name: "change",
    fixture: "change-json.txt",
    argv: ["change", "--format", "json", "--", "HASH"],
    invoke: (c) => c.change({ ...call, hash: "HASH" }),
  },
  {
    name: "change with provenance",
    fixture: "change-provenance-json.txt",
    argv: ["change", "--format", "json", "--", "HASH"],
    invoke: (c) => c.change({ ...call, hash: "HASH" }),
  },
  {
    name: "view list",
    fixture: "view-list-json.txt",
    argv: ["view", "list", "--json"],
    invoke: (c) => c.viewList(call),
  },
  {
    name: "triage review",
    fixture: "triage-review-json.txt",
    argv: ["triage", "review", "--json", "--into=dev", "--", "feature"],
    invoke: (c) => c.triageReview({ ...call, view: "feature", into: "dev" }),
  },
  {
    name: "triage review of a view without candidate changes",
    fixture: "triage-review-empty-json.txt",
    argv: ["triage", "review", "--json", "--into=dev", "--", "feature"],
    invoke: (c) => c.triageReview({ ...call, view: "feature", into: "dev" }),
  },
  {
    name: "query search",
    fixture: "query-search-json.txt",
    argv: ["query", "search", "--json", "--limit=5", "--", "greet"],
    invoke: (c) => c.querySearch({ ...call, query: "greet", limit: 5 }),
  },
  {
    name: "query code",
    fixture: "query-code-json.txt",
    argv: ["query", "code", "--json", "--max-results=5", "--", "greet"],
    invoke: (c) => c.queryCode({ ...call, pattern: "greet", limit: 5 }),
  },
  {
    name: "filtered query code",
    fixture: "query-code-json.txt",
    argv: ["query", "code", "--json", "--path-filter=src/*", "--file-type=ts", "--case-insensitive", "--", "-greet"],
    invoke: (c) =>
      c.queryCode({ ...call, pattern: "-greet", pathFilter: "src/*", fileType: "ts", caseInsensitive: true }),
  },
  {
    name: "triage candidates",
    fixture: "triage-candidates-json.txt",
    argv: ["triage", "candidates", "--json", "--into=dev", "--", "fixture-feature"],
    invoke: (c) => c.triageCandidates({ ...call, view: "fixture-feature", into: "dev" }),
  },
  {
    name: "memory list",
    fixture: "memory-list-json.txt",
    argv: ["memory", "list", "--json", "--limit=20"],
    invoke: (c) => c.memoryList({ ...call, limit: 20 }),
  },
  {
    name: "memory show",
    fixture: "memory-show-json.txt",
    argv: ["memory", "show", "--json", "--", "01m8ftn3zh35e1evsx9qj5jkzm"],
    invoke: (c) => c.memoryShow({ ...call, id: "01m8ftn3zh35e1evsx9qj5jkzm" }),
  },
  {
    name: "query entities",
    fixture: "query-entities-json.txt",
    argv: ["query", "entities", "--json", "--", "src/greet.ts"],
    invoke: (c) => c.queryEntities({ ...call, filePath: "src/greet.ts" }),
  },
  {
    name: "query neighbors",
    fixture: "query-neighbors-json.txt",
    argv: ["query", "neighbors", "--json", "--depth=2", "--", "urn:x"],
    invoke: (c) => c.queryNeighbors({ ...call, nodeId: "urn:x", depth: 2 }),
  },
  {
    name: "G10 depth-two neighbors",
    fixture: "query-neighbors.json",
    argv: ["query", "neighbors", "--json", "--depth=2", "--", g10Node],
    invoke: (c) => c.queryNeighbors({ ...call, nodeId: g10Node, depth: 2 }),
  },
  {
    name: "G10 callers",
    fixture: "query-callers.json",
    argv: ["query", "callers", "--json", "--", "createHooks"],
    invoke: (c) => c.queryCallers({ ...call, symbol: "createHooks" }),
  },
  {
    name: "publication validation",
    fixture: "query-validate-publication-json.txt",
    argv: ["query", "validate", "--profile", "publication", "--format", "json"],
    invoke: (c) => c.queryValidatePublication(call),
  },
  {
    name: "vault context",
    fixture: "vault-context-json.txt",
    argv: ["vault", "context", "--json", "--files=src/a b.ts", "--limit=3", "--", "greet"],
    invoke: (c) => c.vaultContext({ ...call, query: ["greet"], files: ["src/a b.ts"], limit: 3 }),
  },
  {
    name: "intent list",
    fixture: "intent-list-json.txt",
    argv: ["intent", "list", "--json"],
    invoke: (c) => c.intentList(call),
  },
  {
    name: "intent show",
    fixture: "intent-show-json.txt",
    argv: ["intent", "show", "--json", "--", "FIXT::1"],
    invoke: (c) => c.intentShow({ ...call, id: "FIXT::1" }),
  },
  {
    name: "G10 linked intent",
    fixture: "intent-show.json",
    argv: ["intent", "show", "--json", "--", "OMO::g10-synthetic::1"],
    invoke: (c) => c.intentShow({ ...call, id: "OMO::g10-synthetic::1" }),
  },
  {
    name: "G10 provenance trace",
    fixture: "provenance-trace.json",
    argv: ["provenance", "trace", "--json", "--", g10Change],
    invoke: (c) => c.provenanceTrace({ ...call, hash: g10Change }),
  },
  {
    name: "agent status",
    fixture: "agent-status-json.txt",
    argv: ["agent", "status", "--json"],
    invoke: (c) => c.agentStatus(call),
  },
  {
    name: "agent status with a session",
    fixture: "agent-status-session-json.txt",
    argv: ["agent", "status", "--json"],
    invoke: (c) => c.agentStatus(call),
  },
  {
    name: "session ledger",
    fixture: "session-show-ledger.json",
    argv: ["session", "show", "--json", "--", "cost-evidence-pi"],
    invoke: (c) => c.sessionShow({ ...call, sessionId: "cost-evidence-pi" }),
  },
  {
    name: "lifecycle status",
    fixture: "agent-lifecycle-status-json.txt",
    argv: ["agent", "lifecycle", "status", "--json"],
    invoke: (c) => c.lifecycleStatus(call),
  },
]

describe("atomic client read contracts (0.22.1 fixtures)", () => {
  for (const readCase of READ_CASES) {
    test(`#given the pinned ${readCase.name} output #when read #then every captured field survives validation`, async () => {
      // given
      const fixture = readFixture(readCase.fixture)
      const { client, requests } = clientReplaying(exited(fixture))

      // when
      const result = await readCase.invoke(client)

      // then
      expect(result).toEqual(JSON.parse(fixture))
      expect(requests.map((request) => request.args)).toEqual([readCase.argv])
    })
  }

  test.each(["query-plan", "query-plan-patch-evidence"])(
    "#given a G10 %s plan #when executed #then one invocation round-trips the captured JSON",
    async (name) => {
      // given
      const input: unknown = JSON.parse(readFixture(`${name}-input.json`))
      const plan = AtomicQueryPlanInputSchema.parse(input)
      const fixture = readFixture(`${name}.json`)
      const { client, requests } = clientReplaying(exited(fixture))

      // when
      const result = await client.queryPlan({ ...call, plan })

      // then
      expect(result).toEqual(JSON.parse(fixture))
      expect(requests.map(({ args, stdin }) => ({ args, stdin }))).toEqual([
        { args: ["query", "plan", "--json"], stdin: JSON.stringify(input) },
      ])
    },
  )

  test("#given signed G10 provenance #when parsed #then the proof and graph survive", () => {
    const fixture: unknown = JSON.parse(readFixture("provenance-show.json"))
    expect<unknown>(AtomicSignedProvenanceSchema.parse(fixture)).toEqual(fixture)
  })

  test("#given an Atomic pending authorship summary #when read #then native fields survive without invented usage totals", async () => {
    // given
    const fixture = readFixture("agent-attest-pending.txt")
    const { client, requests } = clientReplaying(exited(fixture))

    // when
    const result = await client.attestSummary({ ...call, view: "tiny-cliff-8ae7", pending: "dev" })

    // then
    expect(result).toEqual({
      summary: fixture.trimEnd(),
      pending_work: "tiny-cliff-8ae7 \u2192 dev",
      ai_authored: "50% (1 of 2 authored changes)",
      human_authored: "1 change",
      ai_sources: "OpenAI 1",
      tools: "Pi 1",
    })
    expect(requests.map(({ args }) => args)).toEqual([
      ["agent", "attest", "--summary", "--no-color", "--view=tiny-cliff-8ae7", "--pending=dev"],
    ])
  })
})

describe("atomic blame text contract", () => {
  test("#given a recorded insertion with restarted numbering #when blamed #then the insertion has its actual file position", async () => {
    // given
    const { client, requests } = clientReplaying(exited(g10BlameText))
    const derived = JSON.parse(readFixture("blame.json"))

    // when
    const lines = await client.blame({ ...call, path: g10Path })

    // then
    expect(
      lines.map(({ hash, author, date, reportedLine, text }) => ({
        hashes: [hash],
        author,
        date,
        reported_line: reportedLine,
        text,
      })),
    ).toEqual(derived.lines)
    expect(lines.at(-1)).toMatchObject({ hash: g10Change, line: 105, reportedLine: 2 })
    expect(requests.map(({ args }) => args)).toEqual([["blame", "--no-color", "--", g10Path]])
  })

  test("#given a valid blame prefix followed by a malformed row #when blamed #then the entire response is rejected", async () => {
    // given
    const firstRow = g10BlameText.split("\n")[0]
    const { client } = clientReplaying(exited(`${firstRow}\nunrecognized output\n`))

    // when / then
    await expect(client.blame({ ...call, path: g10Path })).rejects.toMatchObject({
      code: "invalid_response",
      sideEffectsPossible: false,
    })
  })
})

describe("atomic memory verification", () => {
  test("#given a verified signature #when verified #then the memory and author are returned", async () => {
    // given
    const { client, requests } = clientReplaying(exited(readFixture("memory-verify.txt")))

    // when
    const verification = await client.memoryVerify({ ...call, id: "01m8ftn3zh35e1evsx9qj5jkzm" })

    // then
    expect(verification).toEqual({
      id: "01m8ftn3zh35e1evsx9qj5jkzm",
      author: "did:atomic:FIXTUREAUTHORAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
    })
    expect(requests.map((request) => request.args)).toEqual([["memory", "verify", "--", "01m8ftn3zh35e1evsx9qj5jkzm"]])
  })

  test("#given an unknown memory #when verified #then it fails as command_failed without side effects", async () => {
    // given
    const { client } = clientReplaying(exited("", 1, readFixture("memory-not-found.stderr.txt")))

    // when
    const error = await rejection(client.memoryVerify({ ...call, id: "missing" }))

    // then
    expect([error.code, error.sideEffectsPossible]).toEqual(["command_failed", false])
  })

  test("#given exit 0 without the verified line #when verified #then the response is invalid", async () => {
    // given
    const { client } = clientReplaying(exited("Verification skipped\n"))

    // when
    const error = await rejection(client.memoryVerify({ ...call, id: "01m8ftn3zh35e1evsx9qj5jkzm" }))

    // then
    expect(error.code).toBe("invalid_response")
  })
})

describe("atomic client failure mapping", () => {
  test("does not accept a publication report accompanying an unrelated command failure", async () => {
    // given
    const { client } = clientReplaying(exited(readFixture("query-validate-publication-json.txt"), 1, "query failed"))

    // when
    const error = await rejection(client.queryValidatePublication(call))

    // then
    expect([error.code, error.sideEffectsPossible]).toEqual(["command_failed", false])
  })

  test("#given a usage error block on exit 2 #when status runs #then it is command_failed naming the CLI code", async () => {
    // given
    const { client } = clientReplaying(exited("", 2, readFixture("usage-unknown-arg.stderr.txt")))

    // when
    const error = await rejection(client.status(call))

    // then
    expect(error.code).toBe("command_failed")
    expect(error.message).toContain("unknown-arg")
  })

  test("#given the same usage block with exit 0 #when log runs #then it still fails instead of parsing stdout", async () => {
    // given
    const { client } = clientReplaying(
      exited(readFixture("log-json.txt"), 0, readFixture("usage-invalid-value.stderr.txt")),
    )

    // when
    const error = await rejection(client.log(call))

    // then
    expect(error.code).toBe("command_failed")
    expect(error.message).toContain("invalid-value")
  })

  test("#given exit 3 outside a repository #when status runs #then it is not_repository", async () => {
    // given
    const { client } = clientReplaying(exited("", 3, readFixture("not-repository.stderr.txt")))

    // when
    const error = await rejection(client.status(call))

    // then
    expect(error.code).toBe("not_repository")
    expect(error.retryable).toBe(false)
  })

  test("#given another Atomic process holds the store once #when a read runs #then it is retried and succeeds", async () => {
    // given
    let attempts = 0
    const replay = createReplaySpawn(() =>
      attempts++ === 0 ? exited("", 3, readFixture("store-busy.stderr.txt")) : exited(readFixture("status-json.txt")),
    )
    const client = createAtomicClient({
      executable: "/opt/atomic/bin/atomic",
      spawn: replay.spawn,
      environment: {},
      version: SUPPORTED,
    })

    // when
    const status = await client.status(call)

    // then
    expect(status.schema_version).toBe(1)
    expect(replay.requests).toHaveLength(2)
  })

  test("#given a store that stays busy and a caller that gives up meanwhile #when a mutation runs #then it is lock_timeout with no side effects", async () => {
    // given
    const controller = new AbortController()
    const replay = createReplaySpawn(() => {
      controller.abort()
      return exited("", 3, readFixture("store-busy.stderr.txt"))
    })
    const client = createAtomicClient({
      executable: "/opt/atomic/bin/atomic",
      spawn: replay.spawn,
      environment: {},
      version: SUPPORTED,
    })
    const { requests } = replay

    // when
    const error = await rejection(client.opUndo({ ...call, id: "ABCD", signal: controller.signal }))

    // then
    expect([error.code, error.sideEffectsPossible, error.retryable]).toEqual(["lock_timeout", false, true])
    expect(requests).toHaveLength(1)
  })

  test("#given truncated JSON #when status runs #then it is invalid_response", async () => {
    // given
    const fixture = readFixture("status-json.txt")
    const { client } = clientReplaying(exited(fixture.slice(0, fixture.length / 2)))

    // when
    const error = await rejection(client.status(call))

    // then
    expect(error.code).toBe("invalid_response")
  })

  test("#given an error object with exit 0 #when status runs #then it is command_failed", async () => {
    // given
    const { client } = clientReplaying(exited(JSON.stringify({ error: { code: "INTERNAL" } })))

    // when
    const error = await rejection(client.status(call))

    // then
    expect(error.code).toBe("command_failed")
  })

  test("#given a document missing required fields #when diff runs #then it is invalid_response", async () => {
    // given
    const { client } = clientReplaying(exited(JSON.stringify({ schema_version: 1, view: "dev" })))

    // when
    const error = await rejection(client.diff(call))

    // then
    expect(error.code).toBe("invalid_response")
  })

  test("#given an unsupported schema_version #when status runs #then it is invalid_response", async () => {
    // given
    const document = { ...JSON.parse(readFixture("status-json.txt")), schema_version: 2 }
    const { client } = clientReplaying(exited(JSON.stringify(document)))

    // when
    const error = await rejection(client.status(call))

    // then
    expect(error.code).toBe("invalid_response")
  })

  test("#given the executable vanished #when spawning fails with ENOENT #then it is binary_missing", async () => {
    // given
    const { client } = clientReplaying({ kind: "spawn_failed", errorCode: "ENOENT", message: "spawn ENOENT" })

    // when
    const error = await rejection(client.status(call))

    // then
    expect(error.code).toBe("binary_missing")
  })

  test("#given a timeout #when a read or a mutation times out #then only the read is retryable", async () => {
    // given
    const { client } = clientReplaying({ kind: "timeout" })

    // when
    const read = await rejection(client.status(call))
    const mutation = await rejection(client.vaultSync(call))

    // then
    expect([read.code, read.retryable, read.sideEffectsPossible]).toEqual(["timeout", true, false])
    expect([mutation.code, mutation.retryable, mutation.sideEffectsPossible]).toEqual(["timeout", false, true])
  })

  test("#given an output overflow or cancellation #when reading #then each maps to its own code", async () => {
    // given
    const overflow = clientReplaying({ kind: "output_limit", stream: "stdout" }).client
    const cancelled = clientReplaying({ kind: "cancelled" }).client

    // when
    const errors = await Promise.all([rejection(overflow.diff(call)), rejection(cancelled.diff(call))])

    // then
    expect(errors.map((error) => error.code)).toEqual(["output_limit", "cancelled"])
  })

  test("#given a path escaping the repository #when queried #then unsafe_path is raised without spawning", async () => {
    // given
    const { client, requests } = clientReplaying(exited("[]"))

    // when
    const errors = await Promise.all([
      rejection(client.queryEntities({ ...call, filePath: "../outside.ts" })),
      rejection(client.queryEntities({ ...call, filePath: "/etc/passwd" })),
      rejection(client.vaultContext({ ...call, files: ["src/../../x"] })),
    ])

    // then
    expect(errors.map((error) => error.code)).toEqual(["unsafe_path", "unsafe_path", "unsafe_path"])
    expect(requests).toEqual([])
  })

  test("#given hostile query text #when searched #then it is passed as one argument after --", async () => {
    // given
    const hostile = "--help; rm -rf ~ $(whoami) 'q' | cat"
    const { client, requests } = clientReplaying(exited("[]"))

    // when
    await client.querySearch({ ...call, query: hostile })

    // then
    expect(requests[0]?.args).toEqual(["query", "search", "--json", "--", hostile])
  })

  test("#given vault context #when called #then the context budget and 128 KiB output cap apply", async () => {
    // given
    const { client, requests } = clientReplaying(exited(readFixture("vault-context-json.txt")))

    // when
    await client.vaultContext(call)

    // then
    expect(requests[0]?.timeoutMs).toBe(1000)
    expect(requests[0]?.outputLimitBytes).toBe(128 * 1024)
  })

  test("#given query validate with projection profile, shape, and node #when non-conforming on exit 1 #then structured report parses without stderr text matching", async () => {
    // given
    const violation = JSON.parse(readFixture("query-validate-publication-violation-json.txt"))
    const projection = { ...violation, profile: "projection" as const }
    const { client, requests } = clientReplaying(exited(JSON.stringify(projection), 1, ""))

    // when
    const report = await client.queryValidate({
      ...call,
      profile: "projection",
      shape: "ChangeAvailability",
      node: "urn:atomic:change:ABC",
    })

    // then
    expect(report.profile).toBe("projection")
    expect(report.conforms).toBe(false)
    expect(report.results).toHaveLength(1)
    expect(requests[0]?.args).toEqual([
      "query",
      "validate",
      "--profile",
      "projection",
      "--format",
      "json",
      "--shape=ChangeAvailability",
      "--node=urn:atomic:change:ABC",
    ])
  })

  test("#given signed provenance show and trace #when called with sign=true #then DataIntegrityProof survives", async () => {
    // given
    const signed = readFixture("provenance-show.json")
    const show = clientReplaying(exited(signed))
    const trace = clientReplaying(exited(signed))

    // when
    const shown = await show.client.provenanceShow({ ...call, hash: g10Change, sign: true, identity: "oliver" })
    const traced = await trace.client.provenanceTrace({ ...call, hash: g10Change, sign: true })

    // then
    expect(shown.proof["@type"]).toBe("DataIntegrityProof")
    expect(traced.proof["@type"]).toBe("DataIntegrityProof")
    expect(show.requests[0]?.args).toEqual(["provenance", "show", "--identity=oliver", "--sign", "--", g10Change])
    expect(trace.requests[0]?.args).toEqual(["provenance", "trace", "--json", "--sign", "--", g10Change])
  })

  test("#given attested triage review #when called with attest=true #then proof and review fields survive", async () => {
    // given
    const review = JSON.parse(readFixture("triage-review-json.txt"))
    const attested = {
      ...review,
      attributedTo: "did:atomic:SIGNER",
      contentHash: "blake3:abcd",
      proof: {
        "@type": "DataIntegrityProof",
        cryptosuite: "eddsa-jcs-2022",
        proofPurpose: "assertionMethod",
        proofValue: "z123",
        verificationMethod: "did:atomic:SIGNER#key-1",
      },
    }
    const { client, requests } = clientReplaying(exited(JSON.stringify(attested)))

    // when
    const result = await client.triageReview({ ...call, view: "feat", into: "dev", attest: true })

    // then
    expect(result.attributedTo).toBe("did:atomic:SIGNER")
    expect(result.proof.cryptosuite).toBe("eddsa-jcs-2022")
    expect(requests[0]?.args).toEqual(["triage", "review", "--attest", "--into=dev", "--", "feat"])
  })

  test("#given query ask #when executed #then answer and tool trace survive", async () => {
    // given
    const payload = {
      answer: "a.ts exports x = 1",
      query: "What is in a.ts?",
      model: "claude-haiku-4-5-20251001",
      input_tokens: 100,
      output_tokens: 20,
      tool_trace: [{ arguments: { path: "a.ts" }, is_error: false, result_preview: "export const x = 1;" }],
    }
    const { client, requests } = clientReplaying(exited(JSON.stringify(payload)))

    // when
    const result = await client.queryAsk({ ...call, question: "What is in a.ts?", maxTurns: 3 })

    // then
    expect(result).toEqual(payload)
    expect(requests[0]?.args).toEqual(["query", "ask", "--json", "--max-turns=3", "--", "What is in a.ts?"])
  })

  test.each(["reactor", "broker"] as const)(
    "#given a %s transport #when opening a remote sandbox #then it reuses that transport instead of spawning a separate CLI",
    async (kind) => {
      // given
      const { mkdtempSync, rmSync, writeFileSync } = await import("node:fs")
      const { tmpdir } = await import("node:os")
      const { join } = await import("node:path")
      const binDir = mkdtempSync(join(tmpdir(), `atomic-sandbox-${kind}-`))
      try {
        const exe = join(binDir, "atomic")
        writeFileSync(exe, "")
        writeFileSync(join(binDir, "atomicd"), "")
        const transportCommands: string[] = []
        const spawnedArgs: string[][] = []
        const pointerOutput = JSON.stringify({
          repository: { authority: "unix:///tmp/atomicd.sock", repository_id: "repo-1" },
          view: "feat",
          view_id: "view-1",
          token: "tok-1",
        })
        const client = createAtomicClient({
          executable: exe,
          version: { major: 0, minor: 22, patch: 1, text: "0.22.1" },
          environment: {},
          spawn: async (request) => {
            spawnedArgs.push([...request.args])
            if (request.args[1] === "open") {
              return exited(
                "usage: atomic sandbox open [OPTIONS] <VIEW>\n  --acting-as <DID>\n  --ttl <SECONDS>\n  --capability <CAP>\n",
              )
            }
            if (request.args[1] === "materialize") {
              return exited("usage: atomic sandbox materialize [OPTIONS]\n  --prefix <PREFIX>\n")
            }
            return exited("")
          },
          transport: {
            kind,
            async execute(command) {
              transportCommands.push(command.operation)
              return pointerOutput
            },
          },
        })

        // when
        const pointer = await client.sandboxOpen({ ...call, view: "feat", ttlSeconds: 60, capabilities: ["read"] })

        // then
        expect(pointer.view).toBe("feat")
        expect(transportCommands).toEqual(["sandbox open"])
        expect(spawnedArgs.some((args) => args.includes("--ttl=60"))).toBe(false)
      } finally {
        rmSync(binDir, { recursive: true, force: true })
      }
    },
  )
})
