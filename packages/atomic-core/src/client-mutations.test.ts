import { describe, expect, test } from "bun:test"

import { createReplaySpawn, exited, readFixture } from "./__fixtures__/replay-spawn"
import {
  ATOMIC_HOOK_VERBS,
  AtomicError,
  type AtomicHookAgent,
  atomicIntentRelations,
  createAtomicClient,
  hasCustomAtomicShapes,
} from "./index"
import type { AtomicSpawnOutcome, AtomicSpawnRequest } from "./process"

const SUPPORTED = { major: 0, minor: 22, patch: 1, text: "0.22.1" }
const call = { cwd: "/tmp/atomic-fixture/repo" }
const INTENT_ID = "FIXT::fixture-author::1"

function clientRouting(
  respond: (request: AtomicSpawnRequest) => AtomicSpawnOutcome,
  version = SUPPORTED,
  executable = "/opt/atomic/bin/atomic",
) {
  const replay = createReplaySpawn(respond)
  const client = createAtomicClient({
    executable,
    spawn: replay.spawn,
    environment: {},
    version,
  })
  return { client, requests: replay.requests }
}

function intentListWithStatus(status: string): string {
  const list: unknown = JSON.parse(readFixture("intent-list-json.txt"))
  if (!Array.isArray(list)) throw new Error("intent list fixture is not an array")
  return JSON.stringify(list.map((entry: Record<string, unknown>) => ({ ...entry, status })))
}

async function rejection(promise: Promise<unknown>): Promise<AtomicError> {
  const error = await promise.then(
    () => undefined,
    (reason: unknown) => reason,
  )
  if (!(error instanceof AtomicError)) throw new Error(`expected an AtomicError, got ${String(error)}`)
  return error
}

describe("atomic client vault mutations", () => {
  test("#given intent new succeeds #when the intent list contains the id #then the created summary is returned", async () => {
    // given
    const { client, requests } = clientRouting((request) =>
      request.args[1] === "new" ? exited(readFixture("intent-new.txt")) : exited(readFixture("intent-list-json.txt")),
    )

    // when
    const created = await client.intentNew({ ...call, title: "-dash title", kind: "feature" })

    // then
    expect(created.id).toBe(INTENT_ID)
    expect(requests.map((request) => request.args)).toEqual([
      ["intent", "new", "--kind=feature", "--", "-dash title"],
      ["intent", "list", "--json"],
    ])
  })

  test("#given intent new reports an id #when the list lacks it #then the outcome is indeterminate", async () => {
    // given
    const { client } = clientRouting((request) =>
      request.args[1] === "new"
        ? exited(readFixture("intent-new.txt"))
        : exited(readFixture("intent-list-empty-json.txt")),
    )

    // when
    const error = await rejection(client.intentNew({ ...call, title: "Fixture intent" }))

    // then
    expect([error.code, error.sideEffectsPossible]).toEqual(["operation_indeterminate", true])
  })

  test("#given a status change #when the read back matches or not #then success requires the typed read", async () => {
    // given
    const matching = clientRouting((request) =>
      request.args[1] === "update"
        ? exited(readFixture("intent-update-needs-review.txt"))
        : exited(intentListWithStatus("needs-review")),
    )
    const stale = clientRouting((request) =>
      request.args[1] === "update"
        ? exited(readFixture("intent-update-needs-review.txt"))
        : exited(intentListWithStatus("backlog")),
    )

    // when
    const updated = await matching.client.intentUpdateStatus({ ...call, id: INTENT_ID, status: "needs-review" })
    const error = await rejection(stale.client.intentUpdateStatus({ ...call, id: INTENT_ID, status: "needs-review" }))

    // then
    expect(updated.status).toBe("needs-review")
    expect(matching.requests[0]?.args).toEqual(["intent", "update", "--status=needs-review", "--", INTENT_ID])
    expect(error.code).toBe("operation_indeterminate")
  })

  test("#given an unknown session #when starting work #then the exit 128 failure is command_failed", async () => {
    // given
    const { client, requests } = clientRouting(() =>
      exited("", 128, readFixture("intent-update-unknown-session.stderr.txt")),
    )

    // when
    const error = await rejection(
      client.intentUpdateStatus({ ...call, id: INTENT_ID, status: "in_progress", sessionId: "ses_x" }),
    )

    // then
    expect([error.code, error.sideEffectsPossible]).toEqual(["command_failed", true])
    expect(requests[0]?.args).toEqual([
      "intent",
      "update",
      "--status=in_progress",
      "--session-id=ses_x",
      "--",
      INTENT_ID,
    ])
  })

  test("#given validate and attest output #when parsed #then the conformance verdict is typed", async () => {
    // given
    const outputs: Record<string, string> = {
      "intent validate": "intent-validate-nonconforming.txt",
      "intent attest": "intent-attest.txt",
      "memory validate": "memory-validate.txt",
      "memory attest": "memory-attest.txt",
    }
    const { client } = clientRouting((request) =>
      exited(readFixture(outputs[request.args.slice(0, 2).join(" ")] ?? "")),
    )

    // when
    const verdicts = await Promise.all([
      client.intentValidate({ ...call, id: INTENT_ID }),
      client.intentAttest({ ...call, id: INTENT_ID }),
      client.memoryValidate({ ...call, id: "m1" }),
      client.memoryAttest({ ...call, id: "m1" }),
    ])

    // then
    expect(verdicts.map((verdict) => verdict.conforms)).toEqual([false, true, true, true])
    expect(verdicts[0]?.violations).toHaveLength(2)
  })

  test("#given structured JSON intent and memory validation #when non-conforming on exit 2 #then violations and evidence_context survive", async () => {
    // given
    const intentJson = JSON.stringify({
      conforms: false,
      evidence_context: {
        intent_id: "urn:atomic:intent:01M8PQV12ZG909FDEE1MANAR7A",
        intent_source_hash: "blake3:source",
        intent_substance_hash: "blake3:substance",
        view_chain: [{ merkle: "MERKLE1", name: "dev", scope: "shared" }],
      },
      results: [{ message: "[IntentShape] missing DID" }, { message: "[IntentShape] missing proof" }],
    })
    const memoryJson = JSON.stringify({
      conforms: false,
      results: [{ message: "[MemoryShape] missing proof" }],
    })
    const { client, requests } = clientRouting((request) =>
      request.args[0] === "intent"
        ? exited(intentJson, 2, "✗ Invalid argument: intent does not conform (2 violation(s))")
        : exited(memoryJson, 0),
    )

    // when
    const intentReport = await client.intentValidate({ ...call, id: INTENT_ID })
    const memoryReport = await client.memoryValidate({ ...call, id: "m1" })

    // then
    expect(intentReport.conforms).toBe(false)
    expect(intentReport.violations).toEqual(["[IntentShape] missing DID", "[IntentShape] missing proof"])
    expect(intentReport.evidence_context?.intent_substance_hash).toBe("blake3:substance")
    expect(memoryReport.conforms).toBe(false)
    expect(memoryReport.violations).toEqual(["[MemoryShape] missing proof"])
    expect(requests.map((r) => r.args)).toEqual([
      ["intent", "validate", "--json", "--evidence-context", "--", INTENT_ID],
      ["memory", "validate", "--json", "--", "m1"],
    ])
  })

  test("#given memory new #when the text starts with a dash #then it stays one option value", async () => {
    // given
    const { client, requests } = clientRouting(() => exited(readFixture("memory-new-json.txt")))

    // when
    const created = await client.memoryNew({
      ...call,
      kind: "lesson",
      text: "-not a flag",
      derivedFrom: ["urn:a", "urn:b"],
    })

    // then
    expect(created).toEqual(JSON.parse(readFixture("memory-new-json.txt")))
    expect(requests[0]?.args).toEqual([
      "memory",
      "new",
      "--kind=lesson",
      "--text=-not a flag",
      "--derived-from=urn:a,urn:b",
      "--json",
    ])
  })

  test("#given an intent with multiple dependsOn edges and motivatedBy #when extracting relations #then all edge types are preserved", () => {
    // given
    const doc = {
      "@id": "urn:atomic:intent:01M8PQV12ZG909FDEE1MANAR7A",
      "@type": "Intent" as const,
      status: "in_progress",
      motivatedBy: "urn:atomic:intent:01M8PQV12ZG909FDEE1MANAR70",
      dependsOn: [
        { edge: "blocks", to: "urn:atomic:intent:01M8PQV12ZG909FDEE1MANAR71" },
        { edge: "reviews", to: "urn:atomic:intent:01M8PQV12ZG909FDEE1MANAR72" },
        { edge: "supersedes", to: "urn:atomic:intent:01M8PQV12ZG909FDEE1MANAR73" },
      ],
    }

    // when
    const relations = atomicIntentRelations(doc)

    // then
    expect(relations).toEqual([
      { edge: "blocks", id: "01M8PQV12ZG909FDEE1MANAR71" },
      { edge: "reviews", id: "01M8PQV12ZG909FDEE1MANAR72" },
      { edge: "supersedes", id: "01M8PQV12ZG909FDEE1MANAR73" },
      { edge: "motivatedBy", id: "01M8PQV12ZG909FDEE1MANAR70" },
    ])
  })

  test("#given .atomic/shapes empty vs containing a .ttl file #when checking custom shapes #then only real shape files return true", async () => {
    // given
    const { mkdir, mkdtemp, rm, writeFile } = await import("node:fs/promises")
    const { tmpdir } = await import("node:os")
    const { join } = await import("node:path")
    const dir = await mkdtemp(join(tmpdir(), "atomic-custom-shapes-"))
    try {
      expect(await hasCustomAtomicShapes(dir)).toBe(false)
      await mkdir(join(dir, ".atomic", "shapes"), { recursive: true })
      expect(await hasCustomAtomicShapes(dir)).toBe(false)
      await writeFile(join(dir, ".atomic", "shapes", "policy.ttl"), "@prefix sh: <http://www.w3.org/ns/shacl#> .\n")
      expect(await hasCustomAtomicShapes(dir)).toBe(true)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe("atomic client hook dispatch", () => {
  const agents = Object.keys(ATOMIC_HOOK_VERBS) as AtomicHookAgent[]
  for (const agent of agents) {
    for (const verb of ATOMIC_HOOK_VERBS[agent]) {
      test(`#given the pinned ${agent} ${verb} payload #when dispatched #then argv and stdin match the shipped integration`, async () => {
        // given
        const payload: Record<string, unknown> = JSON.parse(readFixture(`${agent}-${verb}.json`))
        const { client, requests } = clientRouting(() => exited(""))
        const foreground = agent === "opencode" || (agent === "codex" && verb === "stop")

        // when
        await client.dispatchHook({ ...call, agent, verb, payload, timeoutMs: 30_000 })

        // then
        expect(requests[0]?.args).toEqual(["agent", "hooks", agent, verb, ...(foreground ? ["--foreground"] : [])])
        expect(requests[0]?.stdin).toBe(readFixture(`${agent}-${verb}.json`).trim())
        expect(requests[0]?.timeoutMs).toBe(30_000)
      })
    }
  }

  test("#given a 0.22.1 OpenCode snapshot #when stopping with one fingerprint #then the captured map crosses the wire", async () => {
    // given: real versioned stdout and stdin from a shared checkout.
    const payload: Record<string, unknown> = JSON.parse(readFixture("opencode-stop-explicit-files.json"))
    const { client, requests } = clientRouting((request) =>
      exited(request.args[3] === "file-snapshot" ? readFixture("opencode-file-snapshot.txt") : ""),
    )

    // when
    const snapshot = await client.openCodeFileSnapshot({ ...call, sessionId: "p44-owned" })
    const stop = { ...payload, record_files: { "owned.txt": snapshot.files["owned.txt"] } }
    await client.dispatchHook({ ...call, agent: "opencode", verb: "stop", payload: stop, timeoutMs: 30_000 })

    // then
    expect(snapshot.dirty).toEqual(["foreign.txt", "owned.txt"])
    expect(requests.map(({ args }) => args)).toEqual([
      ["agent", "hooks", "opencode", "file-snapshot"],
      ["agent", "hooks", "opencode", "stop", "--foreground"],
    ])
    expect(requests[0]?.stdin).toBe(JSON.stringify({ cwd: call.cwd, session_id: "p44-owned" }))
    expect(requests[1]?.stdin).toBe(readFixture("opencode-stop-explicit-files.json").trim())
  })
})

describe("atomic client version gate", () => {
  const newer = { major: 0, minor: 23, patch: 0, text: "0.23.0" }
  const memoryHelp = "usage: atomic memory new [OPTIONS]\n  --kind <KIND>\n  --text <TEXT>\n  --json\n"
  const lesson = { ...call, kind: "lesson", text: "fixture lesson" } as const

  test("#given a newer family with compatible memory help #when creating memory #then the typed mutation succeeds", async () => {
    // given
    const { client } = clientRouting(
      (request) => (request.args.includes("--help") ? exited(memoryHelp) : exited(readFixture("memory-new-json.txt"))),
      newer,
      "/opt/atomic/passing/atomic",
    )

    // when
    const created = await client.memoryNew(lesson)

    // then
    expect(created).toEqual(JSON.parse(readFixture("memory-new-json.txt")))
  })

  test("#given newer memory help lacks --json #when creating memory #then only that capability is refused before writing", async () => {
    // given
    const { client, requests } = clientRouting(
      (request) => {
        if (!request.args.includes("--help")) return exited("sync complete")
        if (request.args[0] === "vault") return exited("usage: atomic vault sync [OPTIONS]\n")
        return exited(memoryHelp.replace("  --json\n", ""))
      },
      newer,
      "/opt/atomic/missing-json/atomic",
    )

    // when
    const [error] = await Promise.all([rejection(client.memoryNew(lesson)), client.vaultSync(call)])

    // then
    expect(error).toMatchObject({ code: "version_unsupported", sideEffectsPossible: false })
    expect(error.message).toContain("memory_new")
    expect(requests.filter((request) => !request.args.includes("--help")).map((request) => request.args)).toEqual([
      ["vault", "sync"],
    ])
  })

  test("#given newer help passes but memory output drifts #when creating memory #then the response is not trusted", async () => {
    // given
    const { client } = clientRouting(
      (request) => exited(request.args.includes("--help") ? memoryHelp : '{"id":"m1"}'),
      newer,
      "/opt/atomic/drift/atomic",
    )

    // when
    const error = await rejection(client.memoryNew(lesson))

    // then
    expect(error).toMatchObject({ code: "invalid_response", sideEffectsPossible: true })
  })

  test("#given clients for the same executable and version #when mutating concurrently #then help is shared but versions and binaries do not share it", async () => {
    // given
    const cli = createReplaySpawn((request) =>
      exited(request.args.includes("--help") ? memoryHelp : readFixture("memory-new-json.txt")),
    )
    const executable = "/opt/atomic/cache/atomic"
    const binding = { executable, spawn: cli.spawn, environment: {}, version: newer }
    const clients = [
      createAtomicClient(binding),
      createAtomicClient(binding),
      createAtomicClient({ ...binding, version: { ...newer, patch: 1, text: "0.23.1" } }),
      createAtomicClient({ ...binding, executable: "/opt/atomic/cache-alternate/atomic" }),
    ]

    // when
    await Promise.all(clients.map((client) => client.memoryNew(lesson)))

    // then
    expect(cli.requests.filter((request) => request.args.includes("--help"))).toHaveLength(3)
    expect(cli.requests.filter((request) => !request.args.includes("--help"))).toHaveLength(4)
  })

  test("#given a release older than 0.22.1 #when creating a client #then it is refused", () => {
    // given
    const versions = [
      { major: 0, minor: 22, patch: 0, text: "0.22.0" },
      { major: 0, minor: 21, patch: 9, text: "0.21.9" },
    ]

    // when
    const codes = versions.map((version) => {
      try {
        createAtomicClient({
          executable: "/opt/atomic/bin/atomic",
          spawn: createReplaySpawn(() => exited("")).spawn,
          environment: {},
          version,
        })
        return "created"
      } catch (error) {
        return error instanceof AtomicError ? error.code : "other"
      }
    })

    // then
    expect(codes).toEqual(["version_unsupported", "version_unsupported"])
  })

  test("#given intentDelete and intentLink #when invoked #then they pass exact flags and parse responses", async () => {
    // given
    const { client, requests } = clientRouting((request) => {
      if (request.args[1] === "delete") {
        return exited(JSON.stringify({ deleted: true, id: INTENT_ID, intent_file: ".atomic/vault/intents/1.md" }))
      }
      if (request.args[1] === "link") {
        return exited(`Linked goal 'goal-a' to ${INTENT_ID}\n`)
      }
      return exited("", 2, `unexpected ${request.args.join(" ")}`)
    })

    // when
    const deleted = await client.intentDelete({ ...call, id: INTENT_ID, force: true })
    const deletedNoForce = await client.intentDelete({ ...call, id: INTENT_ID })
    const linked = await client.intentLink({ ...call, id: INTENT_ID, goal: "goal-a" })

    // then
    expect(deleted).toEqual({ deleted: true, id: INTENT_ID, intent_file: ".atomic/vault/intents/1.md" })
    expect(deletedNoForce.deleted).toBe(true)
    expect(linked).toEqual({ id: INTENT_ID, goal: "goal-a", raw: `Linked goal 'goal-a' to ${INTENT_ID}` })
    expect(requests.map((r) => r.args)).toEqual([
      ["intent", "delete", "--force", "--json", "--", INTENT_ID],
      ["intent", "delete", "--json", "--", INTENT_ID],
      ["intent", "link", "--no-color", "--goal=goal-a", "--", INTENT_ID],
    ])
  })

  test("#given status and diff reads #when invoked #then they receive the 30s status timeout budget", async () => {
    // given
    const { client, requests } = clientRouting((request) =>
      request.args[0] === "status"
        ? exited(readFixture("status-json.txt"))
        : exited(readFixture("diff-json.txt")),
    )

    // when
    await client.status(call)
    await client.diff(call)

    // then
    expect(requests.map((r) => r.timeoutMs)).toEqual([30_000, 30_000])
  })
})
