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
