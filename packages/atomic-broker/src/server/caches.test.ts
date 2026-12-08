import { test, expect, afterEach } from "bun:test"
import { mkdtempSync, realpathSync, rmSync, writeFileSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { AtomicError, createAtomicClient, type AtomicTransport } from "@oh-my-opencode/atomic-core"
import { OmoAtomicSettingsSchema } from "@oh-my-opencode/omo-config-core"
import { createProbeCache } from "./probe-cache"
import { createScopeCache } from "./scope-cache"
import { createContextCache } from "./context-cache"
import { createExecHandler } from "./exec-handler"
import { createCheckoutGate } from "./checkout-gate"
import { createHealth } from "./health"
import { openJournal } from "./journal"
const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { force: true, recursive: true })
})
const fixture = (name: string) =>
  readFileSync(join(import.meta.dirname, "../../../atomic-core/src/__fixtures__/0.22.1", name), "utf8")
function setup() {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "caches-")))
  roots.push(root)
  const status = JSON.parse(fixture("status-json.txt"))
  status.repository_root = root
  const views = JSON.parse(fixture("view-list-json.txt"))
  views.repository_root = root
  const hooks = JSON.parse(fixture("agent-status-session-json.txt"))
  const executable = join(root, "binary")
  writeFileSync(executable, "")
  const calls: string[] = []
  let error: AtomicError | undefined,
    block: Promise<void> | undefined,
    time = 0
  const transport: AtomicTransport = {
    kind: "cli",
    async execute(c) {
      calls.push(c.operation)
      if (error) throw error
      if (c.operation === "version") return "atomic 0.22.1"
      if (c.operation === "status") return JSON.stringify(status)
      if (c.operation === "view list") return JSON.stringify(views)
      if (c.operation === "identity whoami") return "Current identity: local"
      if (c.operation === "agent status") return JSON.stringify(hooks)
      if (c.operation === "vault context") {
        await block
        return fixture(c.args.includes("--candidates-only") ? "vault-candidates-json.txt" : "vault-context-json.txt")
      }
      if (c.operation === "intent show") return fixture("intent-show-json.txt")
      if (c.operation === "query entities") return fixture("query-entities-json.txt")
      if (c.operation === "query callers") return fixture("query-callers-json.txt")
      return ""
    },
  }
  const client = createAtomicClient({
    executable,
    transport,
    version: { major: 0, minor: 22, patch: 1, text: "0.22.1" },
  })
  const now = () => time
  const probe = createProbeCache(
      { platform: "linux", repository: root, executable, transport, onMismatch: () => {} },
      now,
    ),
    scope = createScopeCache(client, now),
    context = createContextCache(client, now)
  const exec = createExecHandler({
    transport,
    gate: createCheckoutGate(),
    dropProbe: probe.invalidate,
    dropScope: scope.invalidate,
    dropContext: context.invalidate,
  })
  return {
    root,
    client,
    calls,
    probe,
    scope,
    context,
    hooks,
    now,
    executable,
    exec,
    status,
    views,
    setTime(n: number) {
      time = n
    },
    fail(e?: AtomicError) {
      error = e
    },
    block(p: Promise<void>) {
      block = p
    },
  }
}
test("given positive and negative probe results when time or binary changes then no stale snapshot survives", async () => {
  const c = setup()
  expect((await c.probe.read(c.root)).kind).toBe("ready")
  await c.probe.read(c.root)
  c.setTime(60000)
  await c.probe.read(c.root)
  expect(c.calls.filter((s) => s === "version")).toHaveLength(2)
  writeFileSync(c.executable, "new version")
  c.setTime(65000)
  await c.probe.read(c.root)
  expect(c.calls.filter((s) => s === "version")).toHaveLength(3)
  c.fail(new AtomicError("binary_missing", { operation: "version", sideEffectsPossible: false }))
  expect((await c.probe.read(c.root, true)).kind).toBe("unavailable")
  c.fail()
  c.setTime(69999)
  expect((await c.probe.read(c.root)).kind).toBe("unavailable")
  c.setTime(70000)
  expect((await c.probe.read(c.root)).kind).toBe("ready")
})
test.each(["binary_missing", "spawn_failed", "version_unsupported", "identity_missing"] as const)(
  "given a cached probe when exec reports %s then the next probe checks the binary",
  async (code) => {
    const c = setup()
    await c.probe.read(c.root)
    c.fail(new AtomicError(code, { operation: "test", sideEffectsPossible: false }))
    await expect(
      c.exec({ operation: "test", args: [], mutation: false }, c.root, c.root, new AbortController().signal),
    ).rejects.toMatchObject({ code })
    c.fail()
    await c.probe.read(c.root)
    expect(c.calls.filter((v) => v === "version")).toHaveLength(2)
  },
)
test("given a scope entry when reads, mutations and TTL settle then view list supplies fresh checkout identity without calling status", async () => {
  // given
  const c = setup()
  const call = (op: string, mutation: boolean) =>
    c.exec({ operation: op, args: [], mutation }, c.root, c.root, new AbortController().signal)

  const initialState = c.views.views[0].state

  // when
  const first = await c.scope.read(c.root)
  c.views.views[0].state = "next"
  await call("read", false)

  // then
  expect(first).toEqual({
    repository: c.root,
    view: c.views.current_view,
    state: initialState,
    clean: true,
    needsReindex: false,
  })
  expect(c.calls.filter((op) => op === "view list")).toHaveLength(1)
  expect(c.calls.filter((op) => op === "status")).toHaveLength(0)
  expect((await c.scope.read(c.root)).state).toBe(first.state)

  // when: a mutation fails with uncertain side effects, scope invalidates
  c.fail(new AtomicError("timeout", { operation: "write", sideEffectsPossible: true }))
  await expect(call("write", true)).rejects.toMatchObject({ code: "timeout" })
  c.fail()

  // then
  expect((await c.scope.read(c.root)).state).toBe("next")
  expect(c.calls.filter((op) => op === "view list")).toHaveLength(2)
  expect(c.calls.filter((op) => op === "status")).toHaveLength(0)

  // when: TTL expires
  c.views.views[0].state = "third"
  c.setTime(2000)

  // then
  expect((await c.scope.read(c.root)).state).toBe("third")
  expect(c.calls.filter((op) => op === "view list")).toHaveLength(3)
  expect(c.calls.filter((op) => op === "status")).toHaveLength(0)
})

test("given a seeded status in scope cache when reading within TTL then clean, needsReindex and peek return the seeded snapshot without calling viewList or status", async () => {
  // given
  const c = setup()
  const seededStatus = {
    ...c.status,
    view: "seeded-view",
    state: "seeded-state",
    clean: false,
    needs_reindex: true,
  }

  // when
  c.scope.seed(c.root, seededStatus)
  const read = await c.scope.read(c.root)

  // then
  expect(read).toEqual({
    repository: c.root,
    view: "seeded-view",
    state: "seeded-state",
    clean: false,
    needsReindex: true,
  })
  expect(c.scope.peek(c.root)).toEqual(seededStatus)
  expect(c.calls.filter((op) => op === "view list")).toHaveLength(0)
  expect(c.calls.filter((op) => op === "status")).toHaveLength(0)
})
test("given POSIX and Windows paths in scope cache when invalidating a checkout then child paths clear without evicting sibling prefixes", async () => {
  // given
  let reads = 0
  const stateByCwd = new Map<string, string>()
  const client = {
    async status({ cwd }: { cwd: string }) {
      reads += 1
      return {
        repository_root: cwd,
        view: "dev",
        state: stateByCwd.get(cwd) ?? `s-${reads}`,
        clean: true,
        needs_reindex: false,
        entries: [],
      }
    },
  } as unknown as Parameters<typeof createScopeCache>[0]
  const scope = createScopeCache(client, () => 0)

  stateByCwd.set("/repo", "p1")
  stateByCwd.set("/repo/sub", "p2")
  stateByCwd.set("/repo-other", "p3")
  stateByCwd.set("C:\\repo", "w1")
  stateByCwd.set("C:\\repo\\sub", "w2")
  stateByCwd.set("C:\\repo-other", "w3")

  await scope.read("/repo")
  await scope.read("/repo/sub")
  await scope.read("/repo-other")
  await scope.read("C:\\repo")
  await scope.read("C:\\repo\\sub")
  await scope.read("C:\\repo-other")

  stateByCwd.set("/repo", "p1-new")
  stateByCwd.set("/repo/sub", "p2-new")
  stateByCwd.set("/repo-other", "p3-new")
  stateByCwd.set("C:\\repo", "w1-new")
  stateByCwd.set("C:\\repo\\sub", "w2-new")
  stateByCwd.set("C:\\repo-other", "w3-new")

  // when
  scope.invalidate("/repo/")
  scope.invalidate("C:\\repo\\")

  // then
  expect((await scope.read("/repo")).state).toBe("p1-new")
  expect((await scope.read("/repo/sub")).state).toBe("p2-new")
  expect((await scope.read("/repo-other")).state).toBe("p3")
  expect((await scope.read("C:\\repo")).state).toBe("w1-new")
  expect((await scope.read("C:\\repo\\sub")).state).toBe("w2-new")
  expect((await scope.read("C:\\repo-other")).state).toBe("w3")
})
test("given concurrent readers when one cancels then the shared retrieval survives and keys track content, settings and epochs", async () => {
  const c = setup()
  const scope = await c.scope.read(c.root),
    policy = OmoAtomicSettingsSchema.parse({}).context
  const p = { cwd: c.root, sessionId: "s", policy, files: ["b", "a"], tiers: ["vault-v1" as const], query: "alpha" }
  const controller = new AbortController(),
    signal = new AbortController().signal,
    release = Promise.withResolvers<void>()
  c.block(release.promise)
  const lost = c.context.read(p, scope, controller.signal),
    kept = c.context.read(p, scope, signal)
  controller.abort()
  await expect(lost).rejects.toThrow()
  release.resolve()
  const initial = await kept
  expect(initial.reference).toBeDefined()
  expect(c.calls.filter((v) => v === "vault context")).toHaveLength(1)
  expect((await c.context.read({ ...p, files: ["a", "b", "b"] }, scope, signal)).cache).toBe("hit")
  for (const variation of [
    { query: "beta" },
    { files: ["c"] },
    { limit: 1 },
    { budgetChars: 256 },
    { intentId: "topic" },
  ])
    expect((await c.context.read({ ...p, ...variation }, scope, signal)).cacheKey).not.toBe(initial.cacheKey)
  for (const changed of [{ view: "other" }, { state: "other" }])
    expect((await c.context.read(p, { ...scope, ...changed }, signal)).cacheKey).not.toBe(initial.cacheKey)
  c.setTime(policy.cache_ttl_ms)
  expect((await c.context.read(p, scope, signal)).cache).toBe("miss")
  await c.exec({ operation: "memory new", args: [], mutation: true }, c.root, c.root, signal)
  expect((await c.context.read(p, scope, signal)).cacheKey).not.toBe(initial.cacheKey)
})
test("given a warm context cache hit when intentId is set then neither prepare nor retrieve runs subprocesses, and query enrich / op rewind invalidate the cache", async () => {
  const c = setup()
  const scope = await c.scope.read(c.root)
  const policy = OmoAtomicSettingsSchema.parse({}).context
  const intentId = "urn:atomic:intent:" + "A".repeat(26)
  const request = {
    cwd: c.root,
    sessionId: "s",
    policy,
    files: ["src/index.ts"],
    intentId,
    tiers: ["vault-v1" as const],
  }
  const first = await c.context.read(request, scope, new AbortController().signal)
  expect(first.cache).toBe("miss")
  const callsAfterFirst = c.calls.length
  const second = await c.context.read(request, scope, new AbortController().signal)
  expect(second.cache).toBe("hit")
  expect(c.calls.length).toBe(callsAfterFirst)

  await c.exec({ operation: "query enrich", args: [], mutation: true }, c.root, c.root, new AbortController().signal)
  const afterEnrich = await c.context.read(request, scope, new AbortController().signal)
  expect(afterEnrich.cache).toBe("miss")

  await c.exec({ operation: "op rewind", args: [], mutation: true }, c.root, c.root, new AbortController().signal)
  const afterRewind = await c.context.read(request, scope, new AbortController().signal)
  expect(afterRewind.cache).toBe("miss")
})
test("given a native failing verb when reading health then it is scoped and clears only after same-verb success", async () => {
  const c = setup()
  const j = await openJournal(join(c.root, "journal"), { nonce: "owner", pid: process.pid, startedAt: "now" }, () => {})
  const session = c.hooks.hook_sessions[0].session_id
  await j.transitions.queued({
    session: {
      sessionId: session,
      agent: "codex",
      cwd: c.root,
      repository: c.root,
      checkout: c.root,
      generation: 1,
      owner: "omo",
      timeoutMs: 5000,
    },
    event: { agent: "codex", verb: "session-start", payload: { session_id: session } },
    admission: "queued",
    eventId: "a",
  })
  const h = createHealth(c.client, c.root, j)
  c.hooks.hook_sessions[0].health.verbs.stop.outcome = "failed"
  c.hooks.hook_health = [{ name: "codex", last_fired: null, last_error: null, failing_verbs: ["stop"] }]
  expect((await h.read()).healthy).toBe(false)
  expect((await h.read("other")).healthy).toBe(true)
  expect((await h.read(session)).atomic?.failingVerbs).toEqual(["stop"])
  h.fail(session, "stop", "command_failed")
  h.ok(session, "after-tool")
  c.hooks.hook_health = []
  c.hooks.hook_sessions = []
  expect((await h.read(session)).healthy).toBe(false)
  h.ok(session, "stop")
  expect((await h.read(session)).healthy).toBe(true)
})

test("given two different prompts against the same repo state when reading context then layer 1 reuses intentShow and queryEntities and invalidate clears both layers", async () => {
  // given
  const c = setup()
  const scope = await c.scope.read(c.root)
  const policy = OmoAtomicSettingsSchema.parse({}).context
  const intentId = "urn:atomic:intent:" + "A".repeat(26)
  const base = {
    cwd: c.root,
    sessionId: "s",
    policy,
    files: ["src/greet.ts"],
    intentId,
    tiers: ["vault-v1" as const],
  }
  const signal = new AbortController().signal

  // when
  const first = await c.context.read({ ...base, query: "unrelated prompt" }, scope, signal)
  const second = await c.context.read({ ...base, query: "Check greet" }, scope, signal)
  const repeat = await c.context.read({ ...base, query: "Check greet" }, scope, signal)

  // then
  expect(first.cache).toBe("miss")
  expect(second.cache).toBe("miss")
  expect(repeat.cache).toBe("hit")
  expect(first.reference).not.toContain("callGreet")
  expect(second.reference).toContain("callGreet")
  expect(c.calls.filter((op) => op === "intent show")).toHaveLength(1)
  expect(c.calls.filter((op) => op === "query entities")).toHaveLength(1)
  expect(c.calls.filter((op) => op === "query callers")).toHaveLength(1)
  expect(c.calls.filter((op) => op === "vault context")).toHaveLength(2)

  // when invalidated
  c.context.invalidate()
  const refreshed = await c.context.read({ ...base, query: "Check greet" }, scope, signal)

  // then both layer 1 and layer 2 miss and reload
  expect(refreshed.cache).toBe("miss")
  expect(c.calls.filter((op) => op === "intent show")).toHaveLength(2)
  expect(c.calls.filter((op) => op === "query entities")).toHaveLength(2)
})

test("given cold-boot probe and scope caches wired together when probing then initial version and status are reused until expiry or refresh", async () => {
  // given
  const c = setup()
  const scope = createScopeCache(c.client, c.now)
  const probe = createProbeCache(
    {
      platform: "linux",
      repository: c.root,
      executable: c.executable,
      transport: {
        kind: "cli",
        async execute(cmd) {
          c.calls.push(cmd.operation)
          if (cmd.operation === "version") return "atomic 0.22.1"
          if (cmd.operation === "status") return JSON.stringify(c.status)
          if (cmd.operation === "identity whoami") return "Current identity: local"
          if (cmd.operation === "agent status") return JSON.stringify(c.hooks)
          return ""
        },
      },
      onMismatch: () => {},
      initialVersion: { major: 0, minor: 22, patch: 1, text: "0.22.1" },
      peekStatus: scope.peek,
      onStatus: scope.seed,
    },
    c.now,
  )

  // when: unseeded cold boot -> probe runs status once and seeds scope
  const firstProbe = await probe.read(c.root)
  const firstScope = await scope.read(c.root)

  // then: 0 version calls (reused initialVersion), 1 status call shared between probe and scope
  expect(firstProbe.kind).toBe("ready")
  expect(firstScope.view).toBe(c.status.view)
  expect(c.calls.filter((op) => op === "version")).toHaveLength(0)
  expect(c.calls.filter((op) => op === "status")).toHaveLength(1)

  // when: pre-seeded scope + refresh=true bypasses cached status and initialVersion
  scope.seed(c.root, c.status)
  await probe.read(c.root, true)
  expect(c.calls.filter((op) => op === "version")).toHaveLength(1)
  expect(c.calls.filter((op) => op === "status")).toHaveLength(2)

  // when: scope expires at 2000ms
  c.setTime(2000)
  await scope.read(c.root)
  expect(c.calls.filter((op) => op === "status")).toHaveLength(2)
  expect(c.calls.filter((op) => op === "view list")).toHaveLength(1)
})
