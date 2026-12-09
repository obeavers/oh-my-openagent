import { expect, test } from "bun:test"

import { createReplaySpawn, exited } from "./__fixtures__/replay-spawn"
import { createAtomicClient } from "./client"
import { createAtomicEnrichScheduler } from "./enrich-scheduler"
import { AtomicError } from "./errors"
import type { AtomicSpawnRequest } from "./process"

const ENRICH_HELP =
  "Enrich the KG from VCS data (changes, files, views)\n\nusage: atomic query enrich [OPTIONS]\n\nOptions:\n      --change <FULL_HASH>  Enrich only this exact recorded change.\n"
const A = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
const B = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
const C = "cccccccccccccccccccccccccccccccc"

function harness(options: { readonly supported: boolean; readonly ledgers: Record<string, readonly string[][]> }) {
  const replay = createReplaySpawn(({ args }: AtomicSpawnRequest) => {
    if (args[1] === "enrich" && args[2] === "--help")
      return exited(options.supported ? ENRICH_HELP : "usage: atomic query enrich\n")
    if (args[1] === "enrich") return exited("Enriched.\n")
    if (args[0] === "session" && args[1] === "show") {
      const sessionId = args.at(-1) ?? ""
      const turns = (options.ledgers[sessionId] ?? []).map((change_hashes, index) => ({
        session_id: sessionId,
        turn_number: index + 1,
        change_hashes,
      }))
      return exited(JSON.stringify([{ session_id: sessionId, turn_count: turns.length }, turns]))
    }
    return exited("", 4, "unexpected operation")
  })
  const client = createAtomicClient({
    executable: "atomic",
    environment: {},
    version: { major: 0, minor: 22, patch: 1, text: "0.22.1" },
    spawn: replay.spawn,
  })
  const timers: { callback: () => void; ms: number }[] = []
  const warnings: string[] = []
  const scheduler = createAtomicEnrichScheduler({
    client,
    cwd: "/checkout",
    debounceMs: 5000,
    warn: (code) => warnings.push(code),
    setTimer: (callback, ms) => {
      const handle = { callback, ms }
      timers.push(handle)
      return handle
    },
    clearTimer: (handle) => {
      const index = timers.indexOf(handle as (typeof timers)[number])
      if (index !== -1) timers.splice(index, 1)
    },
  })
  const fire = async () => {
    const pending = timers.splice(0)
    for (const timer of pending) timer.callback()
    await scheduler.flush()
  }
  const enriches = () =>
    replay.requests
      .filter((request) => request.args[1] === "enrich" && request.args[2] !== "--help")
      .map((request) => request.args.slice(2))
  return { scheduler, timers, warnings, fire, enriches, requests: replay.requests }
}

test("#given two stops inside the window and one after #when the timers fire #then each recorded change is enriched once with its full hash", async () => {
  const { scheduler, timers, fire, enriches, warnings } = harness({
    supported: true,
    ledgers: { s1: [[A], [B]], s2: [[B, C]] },
  })

  scheduler.recorded("s1")
  scheduler.recorded("s2")
  expect(timers).toHaveLength(1)
  expect(timers[0]?.ms).toBe(5000)
  await fire()
  scheduler.recorded("s2")
  await fire()

  expect(enriches()).toEqual([[`--change=${A}`, `--change=${B}`, `--change=${C}`]])
  expect(warnings).toEqual([])
})

test("#given a binary whose query enrich lacks --change #when stops are recorded twice #then nothing is enriched and one warning names the capability", async () => {
  const { scheduler, fire, enriches, warnings, requests } = harness({ supported: false, ledgers: { s1: [[A]] } })

  scheduler.recorded("s1")
  await fire()
  scheduler.recorded("s1")
  await fire()

  expect(enriches()).toEqual([])
  expect(requests.filter((request) => request.args[0] === "session")).toHaveLength(0)
  expect(warnings).toEqual(["enrich_unsupported"])
})

test("#given a short or empty change list #when enriching directly #then the client refuses before spawning", async () => {
  const { requests } = harness({ supported: true, ledgers: {} })
  const client = createAtomicClient({
    executable: "atomic",
    environment: {},
    version: { major: 0, minor: 22, patch: 1, text: "0.22.1" },
    spawn: async (request) => {
      requests.push(request)
      return exited("")
    },
  })

  for (const changes of [[], ["abc"]]) {
    const error = await client.queryEnrich({ cwd: "/checkout", changes }).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(AtomicError)
    expect((error as AtomicError).code).toBe("invalid_input")
  }
  expect(requests).toHaveLength(0)
})

test("#given an absorbed-commit turn receipt with empty or missing hashes #when enriching #then absorbed hashes are tolerated and valid siblings still enrich", async () => {
  // given
  const absorbedHash = "dddddddddddddddddddddddddddddddd"
  const replay = createReplaySpawn(({ args }: AtomicSpawnRequest) => {
    if (args[1] === "enrich" && args[2] === "--help") return exited(ENRICH_HELP)
    if (args[1] === "enrich") {
      if (args.includes(`--change=${absorbedHash}`)) {
        return exited("", 1, `error: change ${absorbedHash} not found (absorbed)`)
      }
      return exited("Enriched.\n")
    }
    if (args[0] === "session" && args[1] === "show") {
      const sessionId = args.at(-1) ?? ""
      return exited(
        JSON.stringify([
          { session_id: sessionId, turn_count: 3 },
          [
            { session_id: sessionId, turn_number: 1, change_hashes: [] },
            { session_id: sessionId, turn_number: 2, change_hashes: [absorbedHash], absorbed_into: B },
            { session_id: sessionId, turn_number: 3, change_hashes: [A] },
          ],
        ]),
      )
    }
    return exited("", 4, "unexpected operation")
  })
  const client = createAtomicClient({
    executable: "atomic",
    environment: {},
    version: { major: 0, minor: 23, patch: 0, text: "0.23.0" },
    spawn: replay.spawn,
  })
  const timers: { callback: () => void; ms: number }[] = []
  const warnings: string[] = []
  const scheduler = createAtomicEnrichScheduler({
    client,
    cwd: "/checkout",
    debounceMs: 5000,
    warn: (code) => warnings.push(code),
    setTimer: (callback, ms) => {
      const handle = { callback, ms }
      timers.push(handle)
      return handle
    },
    clearTimer: () => undefined,
  })

  // when
  scheduler.recorded("s-absorbed")
  for (const timer of timers.splice(0)) timer.callback()
  await scheduler.flush()
  // Second stop with the same ledger should not re-attempt the remembered absorbed hash
  scheduler.recorded("s-absorbed")
  for (const timer of timers.splice(0)) timer.callback()
  await scheduler.flush()

  // then
  expect(warnings).toEqual([])
  const enrichCalls = replay.requests
    .filter((r) => r.args[1] === "enrich" && r.args[2] !== "--help")
    .map((r) => r.args.slice(2))
  expect(enrichCalls).toEqual([
    [`--change=${absorbedHash}`, `--change=${B}`, `--change=${A}`],
    [`--change=${absorbedHash}`],
    [`--change=${B}`],
    [`--change=${A}`],
  ])
})
