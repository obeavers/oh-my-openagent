import { expect, test } from "bun:test"

import { AtomicChangeSchema } from "./contracts"
import { readFixture } from "./__fixtures__/replay-spawn"
import { createAtomicWhyInjector } from "./why-injector"

const change = AtomicChangeSchema.parse(JSON.parse(readFixture("change-json.txt")))
const edit = { repository: "/tmp", cwd: "/tmp", tool: "edit", input: { path: "example.ts" } }

function setup(
  blame?: Parameters<typeof createAtomicWhyInjector>[0]["client"]["blame"],
  timeoutMs = blame === undefined ? 1500 : 5,
) {
  const warnings: string[] = []
  const changes: string[] = []
  const injector = createAtomicWhyInjector({
    timeoutMs,
    vaultBudget: 0,
    warn: (code) => {
      warnings.push(code)
    },
    client: {
      blame:
        blame ??
        (async () => [
          {
            hash: change.hash,
            author: "QA",
            date: "2026-11-29",
            line: 1,
            reportedLine: 1,
            text: "fixture",
          },
        ]),
      async change({ hash }) {
        changes.push(hash)
        return change
      },
      async provenanceTrace() {
        throw new Error("Expected no graph for this change")
      },
      async intentShow() {
        throw new Error("Expected no linked intent for this change")
      },
      async queryEntities() {
        return []
      },
      async queryNeighbors() {
        return { nodes: [], edges: [] }
      },
      async vaultContext() {
        throw new Error("Expected vault context to remain off")
      },
    },
  })
  return { injector, warnings, changes }
}

test("#given two sessions #when a file is edited repeatedly #then each session gets one card", async () => {
  // given
  const { injector, changes } = setup()

  // when
  const first = await injector.before({ ...edit, sessionId: "one" })
  const [repeat, newSession, newFile] = await Promise.all([
    injector.before({ ...edit, sessionId: "one" }),
    injector.before({ ...edit, sessionId: "two" }),
    injector.before({ ...edit, sessionId: "one", input: { path: "other.ts" } }),
  ])

  // then
  expect(first).toContain("<atomic-why>")
  expect(repeat).toBeUndefined()
  expect(newSession).toBe(first)
  expect(newFile).toContain("other.ts:1")
  expect(changes).toEqual([change.hash])
})

test("#given a stalled reader #when the edit deadline expires #then no card is delivered and timeout is logged once", async () => {
  // given
  const signals: AbortSignal[] = []
  const { injector, warnings } = setup(({ signal }) => {
    if (signal !== undefined) signals.push(signal)
    return new Promise(() => undefined)
  })

  // when
  const cards = await Promise.all(["one", "two"].map((sessionId) => injector.before({ ...edit, sessionId })))

  // then
  expect(cards).toEqual([undefined, undefined])
  expect(signals.map((signal) => signal.aborted)).toEqual([true, true])
  expect(warnings).toEqual(["timeout"])
})

test("#given a failed fetch #when the same file is edited again #then the card is fetched on the retry", async () => {
  // given
  let calls = 0
  const { injector } = setup(async () => {
    calls += 1
    if (calls === 1) throw new Error("reader unavailable")
    return [{ hash: change.hash, author: "QA", date: "2026-11-29", line: 1, reportedLine: 1, text: "fixture" }]
  }, 1500)

  // when
  const failed = await injector.before({ ...edit, sessionId: "one" })
  const retried = await injector.before({ ...edit, sessionId: "one" })

  // then
  expect(failed).toBeUndefined()
  expect(retried).toContain("<atomic-why>")
})
