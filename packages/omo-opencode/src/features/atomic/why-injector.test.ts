import { afterEach, expect, test } from "bun:test"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { unsafeTestValue } from "../../../../../test-support/unsafe-test-value"
import type { ActiveAtomicRuntime } from "./runtime"
import { createOpenCodeWhyInjector } from "./why-injector"

const HASH = "YY7TTP2NVOHSJV3H6STXX3ACP3QM65FVSAGJLPIHSM7CAJFVOPRA"
const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

function deferred<T>() {
  let resolve: (value: T) => void = () => {}
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

function withinTwoSeconds<T>(promise: Promise<T>, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`waited 2s for ${label}`)), 2_000)
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

test("#given an isolated child edit #when the tool runs #then the why fetch overlaps the edit and reads the sandbox", async () => {
  // given
  const repository = await mkdtemp(join(tmpdir(), "why-repo-"))
  const sandbox = await mkdtemp(join(tmpdir(), "why-sandbox-"))
  roots.push(repository, sandbox)
  await writeFile(join(sandbox, ".atomic-sandbox"), "")
  const started = deferred<{ cwd: string; path: string }>()
  const blame = deferred<void>()
  const runtime = unsafeTestValue<ActiveAtomicRuntime>({
    checkoutRoot: repository,
    settings: { why_timeout_ms: 1500, context: { enabled: false, budget_chars: 0 } },
    ready: {
      client: {
        blame: async (call: { cwd: string; path: string }) => {
          started.resolve(call)
          await blame.promise
          return [{ hash: HASH, author: "QA", date: "2026-11-29", line: 1, reportedLine: 1, text: "x" }]
        },
        change: async () => ({ hash: HASH, message: "Seed the file", has_provenance: false }),
      },
    },
  })
  const why = createOpenCodeWhyInjector(runtime, async () => sandbox)
  const input = { tool: "edit", sessionID: "ses_child", callID: "call-1" }
  const output = { output: "edited", title: "edit", metadata: {} }

  // when
  await withinTwoSeconds(why.before(input, { args: { filePath: join(sandbox, "a.ts") } }), "before to return")
  const fetch = await withinTwoSeconds(started.promise, "the why fetch to start")
  blame.resolve()
  await why.after({ ...input, args: {} }, output)

  // then
  expect(fetch).toMatchObject({ path: "a.ts" })
  expect(fetch.cwd).toBe(sandbox)
  expect(output.output.endsWith("\n\nedited")).toBe(true)
  expect(output.output).toContain(HASH)
})

test("#given a file read before an edit #when the edit runs #then the warmed why card is reused without a second blame call", async () => {
  // given
  const repository = await mkdtemp(join(tmpdir(), "why-warm-repo-"))
  roots.push(repository)
  let blameCalls = 0
  const warmed = deferred<void>()
  const runtime = unsafeTestValue<ActiveAtomicRuntime>({
    checkoutRoot: repository,
    settings: { why_timeout_ms: 1500, context: { enabled: false, budget_chars: 0 } },
    ready: {
      client: {
        blame: async () => {
          blameCalls += 1
          warmed.resolve()
          return [{ hash: HASH, author: "QA", date: "2026-11-29", line: 1, reportedLine: 1, text: "x" }]
        },
        change: async () => ({ hash: HASH, message: "Seed warmed file", has_provenance: false }),
      },
    },
  })
  const why = createOpenCodeWhyInjector(runtime, async () => repository)
  const readInput = { tool: "read", sessionID: "ses_warm", callID: "call-read-1" }
  const readOutput = { output: "file contents", title: "read", metadata: {} }
  const editInput = { tool: "edit", sessionID: "ses_warm", callID: "call-edit-1" }
  const editOutput = { output: "edited", title: "edit", metadata: {} }

  // when
  await why.before(readInput, { args: { filePath: join(repository, "warm.ts") } })
  await why.after({ ...readInput, args: { filePath: join(repository, "warm.ts") } }, readOutput)
  await withinTwoSeconds(warmed.promise, "read warm blame call")
  await why.before(editInput, { args: { filePath: join(repository, "warm.ts") } })
  await why.after({ ...editInput, args: { filePath: join(repository, "warm.ts") } }, editOutput)

  // then
  expect(blameCalls).toBe(1)
  expect(readOutput.output).toBe("file contents")
  expect(editOutput.output).toContain(HASH)
  expect(editOutput.output.endsWith("\n\nedited")).toBe(true)
})

test("#given a sibling session warmed a file #when another session edits that file #then the sibling warm cache is invalidated", async () => {
  // given
  const repository = await mkdtemp(join(tmpdir(), "why-invalidate-repo-"))
  roots.push(repository)
  const hashes = [
    HASH,
    "ZZ7TTP2NVOHSJV3H6STXX3ACP3QM65FVSAGJLPIHSM7CAJFVOPRA",
    "AA7TTP2NVOHSJV3H6STXX3ACP3QM65FVSAGJLPIHSM7CAJFVOPRA",
  ]
  let blameCalls = 0
  const firstWarm = deferred<void>()
  const runtime = unsafeTestValue<ActiveAtomicRuntime>({
    checkoutRoot: repository,
    settings: { why_timeout_ms: 1500, context: { enabled: false, budget_chars: 0 } },
    ready: {
      client: {
        blame: async () => {
          blameCalls += 1
          if (blameCalls === 1) firstWarm.resolve()
          const hash = hashes[blameCalls - 1] ?? HASH
          return [{ hash, author: "QA", date: "2026-11-29", line: 1, reportedLine: 1, text: "x" }]
        },
        change: async ({ hash }: { hash: string }) => ({
          hash,
          message: `Revision ${hashes.indexOf(hash) + 1}`,
          has_provenance: false,
        }),
      },
    },
  })
  const why = createOpenCodeWhyInjector(runtime, async () => repository)
  const filePath = join(repository, "shared.ts")

  // when: session B warms shared.ts, session A edits shared.ts, then session B edits shared.ts
  await why.before({ tool: "read", sessionID: "ses_b", callID: "r1" }, { args: { filePath } })
  await withinTwoSeconds(firstWarm.promise, "session B warm")
  await why.before({ tool: "edit", sessionID: "ses_a", callID: "e1" }, { args: { filePath } })
  await why.after(
    { tool: "edit", sessionID: "ses_a", callID: "e1", args: { filePath } },
    { output: "a", title: "edit", metadata: {} },
  )
  const outB = { output: "b", title: "edit", metadata: {} }
  await why.before({ tool: "edit", sessionID: "ses_b", callID: "e2" }, { args: { filePath } })
  await why.after({ tool: "edit", sessionID: "ses_b", callID: "e2", args: { filePath } }, outB)

  // then: session B refetched after invalidation (1 warm + 1 ses_a + 1 ses_b = 3)
  expect(blameCalls).toBe(3)
  expect(outB.output).toContain("Revision 3")
})
