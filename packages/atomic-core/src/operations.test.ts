import { expect, test } from "bun:test"
import { rm } from "node:fs/promises"
import { dirname } from "node:path"

import { createReplaySpawn, exited, readFixture } from "./__fixtures__/replay-spawn"
import { createAtomicClient } from "./client"
import { createAtomicContextService } from "./context"
import { atomicOperationMutates, atomicRecordingKeyPattern } from "./operation-input"
import { prepareAtomicIntentAttestation, reviewCompletionCommand } from "./intent-workflow"
import { createIntentKickoff } from "./intent-kickoff"
import { createAtomicOperations } from "./operations"
import type { AtomicSpawnRequest } from "./process"

const scope = { cwd: "/checkout", repository: "/checkout", view: "dev", needsReindex: false }
const intentId = "FIXT::fixture-author::1"
const memoryId = "01m8ftn3zh35e1evsx9qj5jkzm"

function setup(respond: (request: AtomicSpawnRequest) => ReturnType<typeof exited>, assignedIntentId?: string) {
  const replay = createReplaySpawn(respond)
  const client = createAtomicClient({
    executable: "atomic",
    environment: {},
    version: { major: 0, minor: 22, patch: 1, text: "0.22.1" },
    spawn: replay.spawn,
  })
  const context = createAtomicContextService({
    client,
    policy: { enabled: true, limit: 5, budget_chars: 8000, timeout_ms: 1000, cache_ttl_ms: 10_000 },
    warn: () => {},
  })
  const operations = createAtomicOperations({ client, context, sessionId: "session", assignedIntentId })
  return {
    client,
    operations,
    ...operations,
    requests: replay.requests,
    retrieve: () => context.inject({ scope, sessionId: "session" }),
    execute: (tool: string, input: unknown) => operations.execute({ tool, input, scope }),
  }
}

test.each([undefined, intentId])(
  "#given an active session assigned %s #when two trackers start across a stale turn #then one intent is bound once",
  async (assigned) => {
    let reads = 0
    const { client, operations, requests } = setup(({ args }) => {
      if (args[0] === "session")
        return exited(JSON.stringify([{ session_id: "session", status: "active", turn_count: reads++ }, []]))
      if (args[1] === "new") return exited(readFixture("intent-new.txt"))
      if (args[1] === "list") return exited(readFixture("intent-list-json.txt").replace("backlog", "in_progress"))
      if (args[1] === "update" && args.includes("--turn=1"))
        return exited("", 128, "stale intent binding: active turn is 2")
      if (args[1] === "update" && args.includes("--turn=2")) return exited("")
      return exited("", 4, "unexpected operation")
    }, assigned)
    const saved: string[] = []
    const kickoff = createIntentKickoff(client, () => {})
    const declare = () =>
      kickoff.start("session", "Deliver fixture", async () => ({
        operations,
        scope,
        save: (id) => {
          saved.push(id)
        },
      }))
    // when
    const linked = await Promise.all([declare(), declare()])
    // then
    expect(linked).toEqual([intentId, intentId])
    expect(saved).toEqual([intentId])
    expect(requests.filter((r) => r.args[1] === "new")).toHaveLength(assigned ? 0 : 1)
    expect(requests.filter((r) => r.args[1] === "update")).toHaveLength(2)
  },
)

test("#given persistent stale rejection #when a session declares more work #then kickoff warns once without repeating mutations", async () => {
  const { client, operations, requests } = setup(
    ({ args }) =>
      args[0] === "session"
        ? exited(JSON.stringify([{ session_id: "session", status: "active", turn_count: 0 }, []]))
        : exited("", 128, "stale intent binding: active turn is 2"),
    intentId,
  )
  const warnings: string[] = []
  const kickoff = createIntentKickoff(client, (_id, code) => warnings.push(code))
  const declare = () => kickoff.start("session", "Fixture", async () => ({ operations, scope, save: () => {} }))
  // when
  expect(await declare()).toBeUndefined()
  expect(await declare()).toBeUndefined()
  // then
  expect(warnings).toEqual(["command_failed"])
  expect(requests.filter((r) => r.args[1] === "update")).toHaveLength(2)
})

test("refuses an implicit second primary intent", async () => {
  // given
  const { execute, requests } = setup(() => exited("unexpected spawn"), intentId)
  // when / then
  await expect(execute("atomic_intent", { operation: "new", title: "Duplicate" })).rejects.toMatchObject({
    code: "ownership_mismatch",
    sideEffectsPossible: false,
  })
  expect(requests).toHaveLength(0)
})

test.each(["review", "remediation"] as const)(
  "authors a %s intent without replacing the primary assignment",
  async (kind) => {
    // given
    const primary = "FIXT::fixture-author::7"
    const { execute, assignedIntent, requests } = setup(({ args }) => {
      if (args[1] === "new" && args.includes(`--kind=${kind}`)) return exited(readFixture("intent-new.txt"))
      if (args[1] === "list") return exited(readFixture("intent-list-json.txt").replace('"feature"', `"${kind}"`))
      return exited(readFixture("vault-candidates-json.txt"))
    }, primary)
    // when
    const result = await execute("atomic_intent", { operation: "new", title: "Fixture intent", kind })
    await execute("atomic_context", {})
    // then
    expect(result).toMatchObject({ id: intentId, kind })
    expect(assignedIntent()).toBe(primary)
    expect(requests.at(-1)?.args).toContain(`--intent=${primary}`)
  },
)

test("concurrent intent creation assigns exactly one intent and context reuses it", async () => {
  // given
  const { execute, assignedIntent, requests } = setup(({ args }) => {
    if (args[1] === "new") return exited(readFixture("intent-new.txt"))
    if (args[1] === "list") return exited(readFixture("intent-list-json.txt"))
    return exited(readFixture("vault-candidates-json.txt"))
  })
  const create = { operation: "new", title: "Fixture intent" }
  // when
  const creations = await Promise.allSettled([execute("atomic_intent", create), execute("atomic_intent", create)])
  const context = await execute("atomic_context", {})
  // then
  expect(creations.map(({ status }) => status)).toEqual(["fulfilled", "rejected"])
  expect(assignedIntent()).toBe(intentId)
  expect(context).toMatchObject({ stale: false })
  expect(requests.filter(({ args }) => args[1] === "new")).toHaveLength(1)
  expect(requests.at(-1)?.args).toContain(`--intent=${intentId}`)
})

test("submitting unsigned work returns a human command without signing or changing its status", async () => {
  // given
  const { execute, requests } = setup(({ args }) => {
    if (args[1] === "sync") return exited("")
    if (args[1] === "show") return exited(readFixture("intent-show.json"))
    if (args[1] === "validate") return exited(readFixture("intent-validate-nonconforming.txt"))
    return exited("unexpected operation", 4)
  })
  // when
  const result = await execute("atomic_intent", { operation: "submit_review", intent_id: intentId })
  // then
  expect(result).toEqual({ kind: "human_assisted", command: `cd -- /checkout && atomic intent attest -- ${intentId}` })
  expect(requests.map(({ args }) => args[1])).toEqual(["sync", "validate", "show"])
})

test("#given real Atomic 0.22.1 JSON nonconforming validate output (exit 2) #when submitting for review #then it prepares attestation", async () => {
  // given
  const payload = JSON.stringify({
    conforms: false,
    evidence_context: {
      intent_id: "urn:atomic:intent:01M8",
      intent_source_hash: "SRC",
      intent_substance_hash: "SUB",
      view_chain: [{ merkle: "STATE", name: "dev", scope: "published" }],
    },
    results: [
      {
        message: `[IntentShape] urn:atomic:intent:01M8 (attributedTo): author (attributedTo) must be present as a DID`,
      },
      {
        message: `[IntentShape] urn:atomic:intent:01M8 (proof): intent must carry a Data Integrity proof`,
      },
    ],
  })
  const { execute, requests } = setup(({ args }) => {
    if (args[1] === "sync") return exited("")
    if (args[1] === "show") return exited(readFixture("intent-show.json"))
    if (args[1] === "validate") return exited(payload, 2)
    return exited("unexpected operation", 4)
  })

  // when
  const result = await execute("atomic_intent", { operation: "submit_review", intent_id: intentId })

  // then
  expect(result).toEqual({ kind: "human_assisted", command: `cd -- /checkout && atomic intent attest -- ${intentId}` })
  expect(requests.map(({ args }) => args[1])).toEqual(["sync", "validate", "show"])
})

test("#given structured SHACL results with source_shape and result_path #when submitting for review #then it prepares attestation even with reworded messages", async () => {
  // given
  const payload = JSON.stringify({
    conforms: false,
    results: [
      { message: "missing author", source_shape: "atomic:IntentShape", result_path: "prov:attributedTo" },
      { message: "missing signature", source_shape: "IntentShape", result_path: "sec:proof" },
    ],
  })
  const { execute } = setup(({ args }) => {
    if (args[1] === "sync") return exited("")
    if (args[1] === "show") return exited(readFixture("intent-show.json"))
    if (args[1] === "validate") return exited(payload, 2)
    return exited("unexpected operation", 4)
  })

  // when
  const result = await execute("atomic_intent", { operation: "submit_review", intent_id: intentId })

  // then
  expect(result).toEqual({ kind: "human_assisted", command: `cd -- /checkout && atomic intent attest -- ${intentId}` })
})

test("#given win32 platform #when formatting human review commands #then cmd-safe quoting and cd /d are used", async () => {
  // given
  const replay = createReplaySpawn(({ args }) =>
    args[1] === "show" ? exited(readFixture("intent-show.json")) : exited("unexpected", 4),
  )
  const client = createAtomicClient({
    executable: "C:\\Program Files\\Atomic\\atomic.exe",
    environment: {},
    version: { major: 0, minor: 22, patch: 1, text: "0.22.1" },
    spawn: replay.spawn,
  })

  // when
  const attest = await prepareAtomicIntentAttestation(client, { cwd: "C:\\my repo", id: intentId }, "win32")
  const complete = reviewCompletionCommand(
    client,
    { cwd: "C:\\my repo", id: intentId, reviewer: 'QA Reviewer\'s "id"' },
    "win32",
  )

  // then
  expect(attest.command).toBe(
    `cd /d "C:\\my repo" && "C:\\Program Files\\Atomic\\atomic.exe" intent attest -- ${intentId}`,
  )
  expect(complete).toBe(
    [
      `cd /d "C:\\my repo"`,
      `"C:\\Program Files\\Atomic\\atomic.exe" vault sync`,
      `"C:\\Program Files\\Atomic\\atomic.exe" intent update --status=done -- ${intentId}`,
      `"C:\\Program Files\\Atomic\\atomic.exe" intent attest "--identity=QA Reviewer's \\"id\\"" -- ${intentId}`,
    ].join(" && "),
  )
})

test("submitting signed, conforming work advances it without reattesting", async () => {
  // given a replay whose intent status changes only when the requested status reaches the CLI
  let status = "backlog"
  const { execute, requests } = setup(({ args }) => {
    switch (args[1]) {
      case "sync":
        return exited("")
      case "validate":
        return exited(readFixture("intent-validate-conforming.txt"))
      case "update":
        status = args[2]?.split("=")[1] ?? status
        return exited("")
      case "list":
        return exited(readFixture("intent-list-json.txt").replace("backlog", status))
      default:
        return exited("unexpected operation", 4)
    }
  })
  // when
  const intent = await execute("atomic_intent", { operation: "submit_review", intent_id: intentId })
  // then
  expect(intent).toMatchObject({ id: intentId, status: "needs-review" })
  expect(requests.map(({ args }) => args[1])).toEqual(["sync", "validate", "update", "list"])
})

test("author submits canonical directives on stdin and preserves Atomic's SHACL messages", async () => {
  // given
  const diagnostic =
    "[IntentShape] urn:atomic:intent:01M8JW60TKHWNP6FM30NEKS99P (proof): intent must carry a Data Integrity proof"
  const { execute, requests } = setup(({ args, stdin }) => {
    switch (args[1]) {
      case "new":
        return exited(readFixture("intent-new.txt"))
      case "list":
        return exited(readFixture("intent-list-json.txt"))
      case "show":
        return exited(readFixture("intent-show.json"))
      case "update":
        return args.includes("--body-stdin") && stdin ? exited("") : exited("", 2)
      case "validate":
        return exited(`conforms: no (1 violation(s))\n  ✗ ${diagnostic}\n`)
      default:
        return exited("", 2)
    }
  })
  // when
  const response = await execute("atomic_intent", {
    operation: "author",
    title: "Typed fixture",
    kind: "feature",
    why: "Track authored content.",
    criteria: ["The fixture can be checked."],
    tasks: [{ text: "Create the fixture.", criteria: [1], files: ["fixture.txt"] }],
    refs: [{ to: "urn:atomic:intent:01M8HYX745ZTATT0M5KZE1NXTB", edge: "depends" }],
    informed_by: ["urn:atomic:memory:source"],
  })
  // then
  expect(response).toMatchObject({
    intent: { id: intentId },
    validation: { conforms: false, violations: [diagnostic] },
  })
  expect(requests.find(({ args }) => args[1] === "update")).toMatchObject({
    args: ["intent", "update", "--body-stdin", "--informed-by=urn:atomic:memory:source", "--", intentId],
    stdin: [
      ":::why\nTrack authored content.\n:::",
      ":::acceptance-criterion{#01M8JW60TKHWNP6FM30NEKS99P-ac-1 status=unmet}\nThe fixture can be checked.\n:::",
      ":::task{#01M8JW60TKHWNP6FM30NEKS99P-1 status=open criteria=01M8JW60TKHWNP6FM30NEKS99P-ac-1}\nCreate the fixture.\n::file-ref{path=fixture.txt}\n:::",
      ":::ref{to=urn:atomic:intent:01M8HYX745ZTATT0M5KZE1NXTB edge=depends}\n:::\n",
    ].join("\n\n"),
  })
})

test("new with a review target scaffolds a linked draft without assigning it to the worker", async () => {
  // given
  const review = "urn:atomic:intent:01M8JW60TKHWNP6FM30NEKS99P"
  const { execute, assignedIntent } = setup(({ args }) => {
    if (args[1] === "new" && args.includes(`--review=${review}`)) return exited(readFixture("intent-new.txt"))
    if (args[1] === "list") return exited(readFixture("intent-list-json.txt").replace('"feature"', '"review"'))
    return exited("", 2)
  })
  // when
  const result = await execute("atomic_intent", { operation: "new", title: "Review fixture", review })
  // then
  expect(result).toMatchObject({ kind: "review" })
  expect(assignedIntent()).toBeUndefined()
})

test("done refuses work that is not a linked review draft", async () => {
  // given
  const { execute, requests } = setup(() => exited(readFixture("intent-show.json")))
  // when / then
  await expect(
    execute("atomic_intent", { operation: "done", intent_id: intentId, reviewer: "Reviewer" }),
  ).rejects.toMatchObject({ code: "review_blocked", sideEffectsPossible: false })
  expect(requests.map(({ args }) => args[1])).toEqual(["show"])
})

test("done refuses the work author as reviewer even when the draft has a reviews edge", async () => {
  // given
  const author = JSON.parse(readFixture("intent-show.json"))
  const { execute, requests } = setup(({ args }) => {
    if (args[0] === "identity")
      return exited(
        JSON.stringify({ name: "Author", type: "user", is_expired: false, id: author.attributedTo.slice(11) }),
      )
    if (args.at(-1) === intentId)
      return exited(
        JSON.stringify({
          "@id": "urn:atomic:intent:01M8HYX745ZTATT0M5KZE1NXTB",
          "@type": "Intent",
          status: "backlog",
          kind: "review",
          dependsOn: [{ edge: "reviews", to: author["@id"] }],
        }),
      )
    return exited(readFixture("intent-show.json"))
  })
  // when / then
  await expect(
    execute("atomic_intent", { operation: "done", intent_id: intentId, reviewer: "Author" }),
  ).rejects.toMatchObject({ code: "review_blocked", sideEffectsPossible: false })
  expect(requests.map(({ args }) => args[1])).toEqual(["show", "show", "show"])
})

test("human-assisted triage returns the independent review command and missing owner trust without signing", async () => {
  // given
  const review = "urn:atomic:intent:01M8JW60TKHWNP6FM30NEKS99P"
  const owner = "did:atomic:YBQ5GGZEN4DX7QJOM6MAN5KCWHN2SGSFILVK3A3YQMXCNBXOIXYA"
  const reviewer = "QA Reviewer's identity"
  const { execute, requests } = setup(({ args }) => {
    if (args.includes("--html")) return exited("")
    if (args.includes("--walkthrough")) {
      const report = JSON.parse(readFixture("triage-review-json.txt"))
      return exited(
        JSON.stringify({
          ...report,
          findings: [
            {
              code: "UNREVIEWED_CHANGE",
              severity: "block",
              focus: review,
              message: "Independent review needed.",
              remedy: "Review.",
            },
            {
              code: "PUBLICATION_GATE",
              severity: "block",
              focus: "turn",
              message: `attestation ABC (session fixture) signer '${owner}' is unknown (not configured) under the configured trust policy`,
              remedy: "Configure trust.",
            },
          ],
        }),
      )
    }
    if (args[0] === "identity")
      return exited(
        JSON.stringify({
          type: "user",
          name: reviewer,
          is_expired: false,
          id: "OYWNU2NQNUGMJN2YS2AIMXV7IP3UEQ7C7KC6T5TFIVXOEJ3GJ3JQ",
        }),
      )
    if (args[1] === "show") return exited(readFixture("intent-show.json"))
    if (args[1] === "new" && args.includes(`--review=${review}`)) return exited(readFixture("intent-new.txt"))
    if (args[1] === "list") return exited(readFixture("intent-list-json.txt").replace('"feature"', '"review"'))
    return exited("", 2)
  })
  // when
  const result = await execute("atomic_intent", { operation: "review", review, reviewer })
  // then
  try {
    expect(result).toMatchObject({
      kind: "human_assisted",
      blockerCodes: ["UNREVIEWED_CHANGE", "PUBLICATION_GATE"],
      configLine: `signers = ["${owner}"]`,
      missingTrustedSigners: [owner],
      draft: { id: intentId },
      command: `cd -- /checkout && atomic vault sync && atomic intent update --status=done -- ${intentId} && atomic intent attest '--identity=QA Reviewer'\\''s identity' -- ${intentId}`,
    })
    expect(requests.map(({ args }) => args[1])).toEqual(["review", "review", "show", "show", "new", "list"])
  } finally {
    if (result && typeof result === "object" && "html" in result && typeof result.html === "string") {
      await rm(dirname(result.html), { recursive: true, force: true })
    }
  }
})

test("submitting a review stops before attestation on an unrelated violation", async () => {
  // given
  const { execute, requests } = setup(({ args }) =>
    args[1] === "sync"
      ? exited("")
      : exited("conforms: no (1 violation(s))\n  ✗ [IntentShape] target (title): missing title\n"),
  )
  // when / then
  await expect(execute("atomic_intent", { operation: "submit_review", intent_id: intentId })).rejects.toMatchObject({
    code: "review_blocked",
  })
  expect(requests.map(({ args }) => args[1])).toEqual(["sync", "validate"])
})

test("submitting a review refuses a report that omits one of its stated findings", async () => {
  // given
  const { execute, requests } = setup(({ args }) =>
    args[1] === "sync"
      ? exited("")
      : exited(readFixture("intent-validate-nonconforming.txt").replace("2 violation", "3 violation")),
  )
  // when / then
  await expect(execute("atomic_intent", { operation: "submit_review", intent_id: intentId })).rejects.toMatchObject({
    code: "invalid_response",
  })
  expect(requests.map(({ args }) => args[1])).toEqual(["sync", "validate"])
})

test("returns the created memory ID when its attestation fails and invalidates cached context", async () => {
  // given
  const { execute, retrieve, requests } = setup(({ args }) =>
    args[0] === "vault"
      ? exited(readFixture("vault-candidates-json.txt"))
      : args[1] === "new"
        ? exited(readFixture("memory-new-json.txt"))
        : exited("", 4, "attestation failed"),
  )
  await retrieve()
  // when
  const result = await execute("atomic_memory", { kind: "decision", text: "Use the verified repository." })
  await retrieve()
  // then
  expect(result).toMatchObject({
    kind: "partial",
    stage: "attest",
    memory: { id: memoryId },
    error: { code: "command_failed" },
  })
  expect(requests.map(({ args }) => args.slice(0, 2))).toEqual([
    ["vault", "context"],
    ["memory", "new"],
    ["memory", "attest"],
    ["vault", "context"],
  ])
})

test("validates the newly attested memory and sync refreshes a previously cached context", async () => {
  // given
  const { execute, retrieve, requests } = setup(({ args }) => {
    if (args[0] === "vault") return args[1] === "sync" ? exited("") : exited(readFixture("vault-candidates-json.txt"))
    return exited(readFixture(`memory-${args[1]}${args[1] === "new" ? "-json" : ""}.txt`))
  })
  await retrieve()
  // when
  await execute("atomic_sync", {})
  await retrieve()
  const result = await execute("atomic_memory", { kind: "decision", text: "Prefer isolated recording." })
  // then
  expect(result).toMatchObject({ kind: "created", memory: { id: memoryId } })
  expect(requests.map(({ args }) => args[1])).toEqual(["context", "sync", "context", "new", "attest", "validate"])
  expect(requests.at(-1)?.args.at(-1)).toBe(memoryId)
})

test("memory reads neither serialize behind mutations nor invalidate cached context", async () => {
  // given
  const { execute, retrieve, requests } = setup(({ args }) =>
    args[0] === "vault"
      ? exited(readFixture("vault-candidates-json.txt"))
      : args[1] === "list"
        ? exited(readFixture("memory-list-json.txt"))
        : args[1] === "show"
          ? exited(readFixture("memory-show-json.txt"))
          : exited(readFixture("memory-verify.txt")),
  )
  await retrieve()
  // when
  const listed = await execute("atomic_memory", { operation: "list" })
  const shown = await execute("atomic_memory", { operation: "show", memory_id: memoryId })
  const verified = await execute("atomic_memory", { operation: "verify", memory_id: memoryId })
  await retrieve()
  // then
  expect(listed).toEqual(JSON.parse(readFixture("memory-list-json.txt")))
  expect(shown).toMatchObject({ memoryKind: "constraint", status: "active" })
  expect(verified).toMatchObject({ id: memoryId })
  expect(requests.map(({ args }) => args.slice(0, 2))).toEqual([
    ["vault", "context"],
    ["memory", "list"],
    ["memory", "show"],
    ["memory", "verify"],
  ])
})

test("a matching revision still fails closed when the real CLI labels its content untrusted", async () => {
  // given
  const raw = readFixture("vault-show-revision-json.txt")
  const { execute, requests } = setup(({ args }) =>
    exited(args[1] === "summaries" ? readFixture("vault-goal-summaries-json.txt") : raw),
  )
  const path = "memory/01m8k0a8vat6qxmezhy8cc18wt.md"
  const revision = "2VQFDZGISD7ECWIT7JME3VCXB2JKK5RSTVPPHLJJH2EB3ITGTNMA"
  // when / then
  await expect(execute("atomic_context", { operation: "pull", path, revision })).rejects.toMatchObject({
    code: "untrusted_historical_data",
    sideEffectsPossible: false,
  })
  expect(requests[0]?.args).toEqual(["vault", "show", `--revision=${revision}`, "--json", "--", path])
  expect(await execute("atomic_context", { operation: "goal_summaries", goal: "fixture" })).toEqual({})
})

test.each([
  ["atomic_memory", { kind: "decision", text: "x" }, true],
  ["atomic_memory", { operation: "new", kind: "decision", text: "x" }, true],
  ["atomic_memory", { operation: "list" }, false],
  ["atomic_memory", { operation: "verify", memory_id: "m" }, false],
  ["atomic_intent", { operation: "show", intent_id: "i" }, false],
  ["atomic_intent", { operation: "graph", intent_id: "i" }, false],
  ["atomic_intent", { operation: "attest", intent_id: "i" }, false],
  ["atomic_intent", { operation: "author" }, true],
  ["atomic_intent", { operation: "delete", intent_id: "i" }, true],
  ["atomic_intent", { operation: "link", intent_id: "i", goal: "g" }, true],
  ["atomic_intent", { operation: "review" }, true],
  ["atomic_intent", { operation: "done" }, false],
  ["atomic_intent", { title: "no operation" }, true],
  ["atomic_sync", {}, true],
  ["atomic_context", {}, false],
  ["atomic_context", { query: "needle" }, false],
  ["atomic_context", { operation: "search", query: "needle" }, false],
  ["atomic_context", { operation: "pull", path: "a", revision: "r" }, false],
  ["atomic_context", { operation: "goal_summaries", goal: "g" }, false],
  ["atomic_context", { operation: "unknown" }, true],
  ["atomic_context", null, true],
  ["atomic_vcs", { operation: "status" }, false],
  ["atomic_vcs", { operation: "diff" }, false],
  ["atomic_vcs", { operation: "log" }, false],
  ["atomic_vcs", { operation: "change", change_hash: "HASH" }, false],
  ["atomic_vcs", { operation: "candidates" }, false],
  ["atomic_vcs", { operation: "triage" }, false],
  ["atomic_vcs", { operation: "view_split" }, false],
  ["atomic_distill", { operation: "plan" }, false],
  ["atomic_distill", { operation: "apply" }, true],
  ["atomic_vcs", { operation: "provenance", change_hash: "HASH" }, false],
  ["atomic_vcs", { operation: "evidence_manifest" }, false],
  ["atomic_vcs", { operation: "evidence_verify" }, false],
  ["atomic_vcs", { operation: "evidence_render" }, false],
  ["atomic_vcs", { operation: "record" }, true],
  ["atomic_unknown_tool", { operation: "read" }, true],
  ["atomic_op", { operation: "log" }, false],
  ["atomic_op", { operation: "show", op_id: "ABCD" }, false],
  ["atomic_op", { operation: "undo" }, true],
  ["atomic_op", { operation: "restore", op_id: "ABCD" }, true],
  ["atomic_op", {}, true],
  ["atomic_query", { operation: "callers", symbol: "createHooks" }, false],
  ["atomic_query", { operation: "neighbors", node_id: "urn:x", depth: 2 }, false],
  ["atomic_query", { operation: "plan" }, false],
  ["atomic_query", { operation: "validate" }, false],
  ["atomic_query", { operation: "ask", question: "q" }, false],
  ["atomic_session", { operation: "show" }, false],
  ["atomic_session", { operation: "status" }, false],
  ["atomic_session", { operation: "attest_summary", pending: "parent" }, false],
  ["atomic_workspace", { operation: "inspect" }, false],
  ["atomic_workspace", { operation: "discard_recording", recording_key: "opencode:1" }, true],
  ["atomic_git_bridge", { operation: "preview" }, false],
  ["atomic_git_bridge", { operation: "verify" }, false],
  ["atomic_git_bridge", { operation: "import", confirm: true }, true],
  ["atomic_git_bridge", { operation: "publish", view: "atomic-0123456789abcdef0123456789abcdef", branch: "b" }, true],
] as const)("classifies %s %j as mutating=%s", (tool, input, mutates) => {
  // given / when / then
  expect(atomicOperationMutates(tool, input)).toBe(mutates)
})

test("#given a pending parent #when summarizing attestations #then Atomic receives the selected and parent views", async () => {
  // given
  const summary = "Pending work: dev → parent\n\nNo authored changes in this view yet."
  const { execute, requests } = setup(() => exited(`${summary}\n`))

  // when
  const result = await execute("atomic_session", { operation: "attest_summary", pending: "parent" })

  // then
  expect(result).toMatchObject({ summary, pending_work: "dev \u2192 parent" })
  expect(requests.map(({ args }) => args)).toEqual([
    ["agent", "attest", "--summary", "--no-color", "--view=dev", "--pending=parent"],
  ])
})

test("#given a view with triage candidates #when atomic_vcs triage runs #then it returns the triage summary and raw review", async () => {
  // given
  const { execute, requests } = setup(({ args }) => {
    if (args[0] === "triage" && args[1] === "review") return exited(readFixture("triage-review-json.txt"))
    return exited("", 4, `unexpected ${args.join(" ")}`)
  })

  // when
  const result = (await execute("atomic_vcs", { operation: "triage", view: "feat", into: "dev" })) as {
    summary: {
      verdict: string
      feature: string
      target: string
      changes: number
      findings_block: number
      triage_code?: string
      findings: Array<{ code: string; severity: string }>
    }
    review: { inputs: { feature: string; target: string }; verdict: string }
  }

  // then
  expect(result.summary).toMatchObject({
    verdict: "blocked",
    feature: result.review.inputs.feature,
    target: result.review.inputs.target,
    changes: 1,
    findings_block: 2,
    triage_code: "ORPHAN_CHANGE",
  })
  expect(result.summary.findings).toHaveLength(2)
  expect(requests.map(({ args }) => args)).toEqual([["triage", "review", "--json", "--into=dev", "--", "feat"]])
})

test("#given recording keys for opencode, pi and codex #when matched against atomicRecordingKeyPattern #then all three harnesses are accepted", () => {
  // given / when / then
  expect(atomicRecordingKeyPattern.test("opencode:1")).toBe(true)
  expect(atomicRecordingKeyPattern.test("pi:42")).toBe(true)
  expect(atomicRecordingKeyPattern.test("codex:7")).toBe(true)
  expect(atomicRecordingKeyPattern.test("codex:0")).toBe(false)
  expect(atomicRecordingKeyPattern.test("other:1")).toBe(false)
})

test.each([
  ["atomic_vcs", { operation: "record" }],
  ["atomic_vcs", { operation: "candidates", into: "--all" }],
  ["atomic_query", { operation: "code", query: "x", file_type: "--json" }],
  ["atomic_query", { operation: "search", query: "x", path_filter: "src" }],
  ["atomic_memory", { operation: "show" }],
  ["atomic_memory", { operation: "list", kind: "decision" }],
  ["atomic_vcs", { operation: "add" }],
  ["atomic_vcs", { operation: "status", limit: 1 }],
  ["atomic_vcs", { operation: "view_split", view: "--from" }],
  ["atomic_vcs", { operation: "view_split", limit: 21 }],
  ["atomic_op", { operation: "restore" }],
  ["atomic_op", { operation: "undo", op_id: "--json" }],
  ["atomic_op", { operation: "show", op_id: "abc" }],
  ["atomic_query", { operation: "entities", query: "needle", file_path: "source.ts" }],
  ["atomic_query", { operation: "callers", symbol: "createHooks", depth: 2 }],
  ["atomic_query", { operation: "plan", plan: { schema_version: 1, steps: [{ type: "kg_enrich" }] } }],
  ["atomic_sync", { cwd: "/different-checkout" }],
  ["atomic_context", { limit: 6 }],
  ["atomic_workspace", { operation: "discard_recording", recording_key: "opencode:9007199254740992" }],
] as const)("rejects invalid or conflicting %s arguments without spawning", async (tool, input) => {
  // given
  const { execute, requests } = setup(() => exited("unexpected spawn"))
  // when / then
  await expect(execute(tool, input)).rejects.toMatchObject({ code: "invalid_input" })
  expect(requests).toHaveLength(0)
})

test("#given an assigned intent #when atomic_intent delete runs #then it deletes with --force and clears the assignment", async () => {
  // given
  const { execute, assignedIntent, requests } = setup(({ args }) => {
    if (args[1] === "delete") {
      return exited(JSON.stringify({ deleted: true, id: intentId, intent_file: ".atomic/vault/intent.md" }))
    }
    return exited("", 4, `unexpected ${args.join(" ")}`)
  }, intentId)

  // when
  const result = await execute("atomic_intent", { operation: "delete", intent_id: intentId })

  // then
  expect(result).toMatchObject({ deleted: true, id: intentId })
  expect(assignedIntent()).toBeUndefined()
  expect(requests.map(({ args }) => args)).toEqual([["intent", "delete", "--force", "--json", "--", intentId]])
})

test("#given a stored intent and goal #when atomic_intent link runs #then it invokes atomic intent link with --goal", async () => {
  // given
  const { execute, requests } = setup(({ args }) => {
    if (args[1] === "link") return exited(`Linked goal 'ship-v1' to intent ${intentId}\n`)
    return exited("", 4, `unexpected ${args.join(" ")}`)
  })

  // when
  const result = await execute("atomic_intent", { operation: "link", intent_id: intentId, goal: "ship-v1" })

  // then
  expect(result).toEqual({
    id: intentId,
    goal: "ship-v1",
    raw: `Linked goal 'ship-v1' to intent ${intentId}`,
  })
  expect(requests.map(({ args }) => args)).toEqual([
    ["intent", "link", "--no-color", "--goal=ship-v1", "--", intentId],
  ])
})
