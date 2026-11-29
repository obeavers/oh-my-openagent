import { expect, test } from "bun:test"

import { createReplaySpawn, exited, readFixture } from "./__fixtures__/replay-spawn"
import { createAtomicClient } from "./client"
import { createAtomicContextService, type AtomicContextDiagnostic } from "./context"

function setup(output = () => exited(readFixture("vault-candidates-json.txt"))) {
  const replay = createReplaySpawn(({ args }) => {
    if (args[0] === "intent" && args.at(-1) === "OPEN::p13-qa::2")
      return exited(readFixture("intent-show-review-json.txt"))
    if (args[0] === "intent") return exited(readFixture("intent-show-json.txt"))
    if (args[1] === "entities") return exited(readFixture("query-entities-json.txt"))
    if (args[1] === "callers") return exited(readFixture("query-callers-json.txt"))
    return output()
  })
  const client = createAtomicClient({
    executable: "atomic",
    environment: {},
    version: { major: 0, minor: 22, patch: 1, text: "0.22.1" },
    spawn: replay.spawn,
  })
  const warnings: AtomicContextDiagnostic[] = []
  const clock = { time: 0 }
  const service = createAtomicContextService({
    client,
    policy: { enabled: true, limit: 5, budget_chars: 8000, timeout_ms: 1000, cache_ttl_ms: 10 },
    warn: ({ code }) => warnings.push(code),
    now: () => clock.time,
  })
  const scope = { cwd: "/checkout", repository: "/checkout", view: "dev", state: "merkle", needsReindex: false }
  const request = { scope, sessionId: "session", query: "type checker" }
  return {
    service,
    request,
    clock,
    warnings,
    requests: replay.requests,
    candidateReads: () => replay.requests.filter(({ args }) => args[1] === "context"),
  }
}

test("coalesces matching context requests and refreshes them at TTL expiry", async () => {
  // given
  const { service, request, clock, requests } = setup()
  // when
  const [initial, equivalent] = await Promise.all([
    service.inject(request),
    service.inject({ ...request, query: "a different prompt" }),
  ])
  await service.inject(request)
  const beforeExpiry = requests.length
  clock.time = 10
  await service.inject(request)
  // then
  expect(initial?.selectedMemoryIds).toEqual(["urn:atomic:memory:01m8k0a8vat6qxmezhy8cc18wt"])
  expect(equivalent).toEqual(initial)
  expect([beforeExpiry, requests.length]).toEqual([1, 2])
})

test("seeds edited files both as file candidates and as search terms", async () => {
  // given
  const { service, request, candidateReads } = setup()
  // when
  await service.inject({ ...request, files: ["b.ts", "a.ts", "b.ts"] })
  await service.inject({ ...request, query: "unrelated prompt", files: ["a.ts", "b.ts"] })
  // then
  expect(candidateReads()).toHaveLength(1)
  expect(candidateReads()[0]?.args).toEqual([
    "vault",
    "context",
    "--json",
    "--files=a.ts",
    "--files=b.ts",
    "--limit=5",
    "--candidates-only",
    "--",
    "a.ts",
    "b.ts",
  ])
})

test("#given the same vault memory revision twice #when injected #then the revision appears once", async () => {
  const fixture = JSON.parse(readFixture("vault-candidates-json.txt"))
  const [row] = fixture.candidates
  const { service, request } = setup(() =>
    exited(JSON.stringify({ ...fixture, candidates: [row, { ...row, why_matched: "file terms" }] })),
  )

  const context = await service.inject(request)

  expect(context?.selectedMemoryIds).toEqual([row.memory_id])
  expect(context?.reference.split(`"memory_id":"${row.memory_id}"`)).toHaveLength(2)
})

test("separates views and intents, then invalidates every view in the repository", async () => {
  // given
  const { service, request, candidateReads } = setup()
  const alternatives = [
    request,
    { ...request, scope: { ...request.scope, view: "member" } },
    { ...request, scope: { ...request.scope, state: "new-merkle" } },
    { ...request, intentId: "intent-a" },
  ]
  // when
  await Promise.all(alternatives.map((item) => service.inject(item)))
  const before = candidateReads().length
  service.invalidate(request.scope.repository)
  await Promise.all(alternatives.map((item) => service.inject(item)))
  // then
  expect([before, candidateReads().length]).toEqual([4, 8])
})

test("does not return or repopulate outdated context when invalidated during retrieval", async () => {
  // given
  let started = () => {}
  const loading = new Promise<void>((resolve) => {
    started = resolve
  })
  const { service, request, requests } = setup(() => {
    started()
    return exited(readFixture("vault-candidates-json.txt"))
  })
  // when
  const obsolete = service.inject(request)
  await loading
  service.invalidate(request.scope.repository)
  const fresh = await service.inject(request)
  // then
  expect(await obsolete).toBeUndefined()
  expect(fresh?.stale).toBe(false)
  expect(requests).toHaveLength(2)
})

test("allocates the narrowed budget in tier order without emitting partial candidate rows", async () => {
  // given
  const { service, request } = setup()
  // when
  const result = await service.inject({ ...request, intentId: "intent", budgetChars: 50 })
  // then
  expect(result?.reference).toContain("Fixture intent")
  expect(result?.reference.length).toBeLessThanOrEqual(50)
  expect(result?.selectedMemoryIds).toEqual([])
})

test("reads the parent intent title through the CLI key rather than the review's canonical URN", async () => {
  // given
  const review = "OPEN::p13-qa::2"
  const { service, request, requests } = setup()
  // when
  const result = await service.inject({ ...request, intentId: review })
  // then
  expect(requests.filter(({ args }) => args[0] === "intent").map(({ args }) => args.at(-1))).toEqual([
    review,
    "OPEN::p13-qa::1",
  ])
  expect(result?.reference).toContain("Fixture intent")
})

test("adds callers only for a named edited symbol or a reviewer", async () => {
  // given
  const { service, request, requests } = setup()
  const edited = { ...request, files: ["src/greet.ts"] }
  // when
  const unrelated = await service.inject(edited)
  const named = await service.inject({ ...edited, query: "Check greet" })
  const reviewed = await service.inject({ ...edited, role: "reviewer" })
  // then
  expect(unrelated?.reference).not.toContain("callGreet")
  expect(named?.reference).toContain("callGreet")
  expect(reviewed).toEqual(named)
  expect(requests.filter(({ args }) => args[1] === "callers")).toHaveLength(1)
})

test("delivers available context with a stale flag and one diagnostic without auto-reindex", async () => {
  // given
  const { service, request, requests, warnings } = setup()
  const stale = { ...request, scope: { ...request.scope, needsReindex: true } }
  // when
  const first = await service.inject(stale)
  const second = await service.inject(stale)
  // then
  expect([first?.stale, second?.stale]).toEqual([true, true])
  expect(warnings).toEqual(["stale_index"])
  expect(requests.map(({ args }) => args.slice(0, 2))).toEqual([["vault", "context"]])
})

test("malformed context fails open, is not cached and warns once per session", async () => {
  // given
  const { service, request, requests, warnings } = setup(() => exited("not JSON"))
  // when
  const results = [await service.inject(request), await service.inject(request)]
  // then
  expect(results).toEqual([undefined, undefined])
  expect(requests).toHaveLength(2)
  expect(warnings).toEqual(["invalid_response"])
})
