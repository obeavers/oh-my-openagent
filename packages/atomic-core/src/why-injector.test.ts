import { expect, test } from "bun:test"

import { AtomicChangeSchema } from "./contracts"
import { readFixture } from "./__fixtures__/replay-spawn"
import { readAtomicWhy } from "./why"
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

test("#given a change linked to multiple intents #when reading why #then all linked intents are returned instead of null", async () => {
  // given
  const hash = change.hash
  const project = "A".repeat(52)
  const intentA = "01M8PQV12ZG909FDEE1MANAR7A"
  const intentB = "01M8PQV12ZG909FDEE1MANAR7B"
  const client: Parameters<typeof readAtomicWhy>[0] = {
    async blame() {
      return [{ hash, author: "QA", date: "2026-11-30", line: 1, reportedLine: 1, text: "fixture" }]
    },
    async change() {
      return { ...change, has_provenance: true }
    },
    async provenanceTrace() {
      return { "@context": "https://atomic.dev/ns/ctx.jsonld", "@id": `urn:atomic:provgraph:${hash}`, "@graph": [] }
    },
    async queryEntities() {
      return []
    },
    async queryNeighbors() {
      return {
        nodes: [],
        edges: [
          {
            from_id: "urn:atomic:turn:1",
            to_id: `urn:atomic:change:blake3-256:${hash}`,
            kind: "https://atomic.dev/ns/workflow#generatedChange",
          },
          {
            from_id: "urn:atomic:turn:1",
            to_id: `urn:atomic:project:${project}:intent:${intentA}`,
            kind: "https://atomic.dev/ns/workflow#hasPlan",
          },
          {
            from_id: "urn:atomic:turn:1",
            to_id: `urn:atomic:project:${project}:intent:${intentB}`,
            kind: "https://atomic.dev/ns/workflow#hasPlan",
          },
        ],
      }
    },
    async intentShow({ id }) {
      return { "@id": `urn:atomic:intent:${id}`, "@type": "Intent", status: "in_progress", title: `Intent ${id}` }
    },
  }

  // when
  const result = await readAtomicWhy(client, { cwd: "/tmp", path: "example.ts" })

  // then
  expect(result?.intents.map((item) => item["@id"])).toEqual([
    `urn:atomic:intent:${intentA}`,
    `urn:atomic:intent:${intentB}`,
  ])
  expect(result?.intent?.["@id"]).toBe(`urn:atomic:intent:${intentA}`)
})
