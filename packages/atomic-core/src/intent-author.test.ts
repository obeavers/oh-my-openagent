import { describe, expect, test } from "bun:test"

import { createReplaySpawn, exited, readFixture } from "./__fixtures__/replay-spawn"
import { createAtomicClient } from "./client"
import { AtomicError } from "./errors"
import { ATOMIC_INTENT_REF_EDGES, atomicIntentAuthorInput, authorAtomicIntent } from "./intent-author"
import type { AtomicSpawnOutcome, AtomicSpawnRequest } from "./process"

const SUPPORTED = { major: 0, minor: 22, patch: 1, text: "0.22.1" }
const call = { cwd: "/tmp/atomic-fixture/repo" }
const INTENT_ID = "FIXT::fixture-author::1"
const TARGET_URN = "urn:atomic:intent:01M8HYX745ZTATT0M5KZE1NXTB"

function baseDraft(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    operation: "author",
    title: "Harden intent authoring",
    kind: "feature",
    why: "Ensure refs, paths, and rollback are reliable.",
    criteria: ["All criteria pass."],
    tasks: [{ text: "Update route file.", criteria: [1], files: ["src/index.ts"] }],
    refs: [],
    informed_by: [],
    ...overrides,
  }
}

function makeClient(respond: (request: AtomicSpawnRequest) => AtomicSpawnOutcome) {
  const replay = createReplaySpawn(respond)
  const client = createAtomicClient({
    executable: "/opt/atomic/bin/atomic",
    spawn: replay.spawn,
    environment: {},
    version: SUPPORTED,
  })
  return { client, requests: replay.requests }
}

describe("atomicIntentAuthorInput", () => {
  test.each(ATOMIC_INTENT_REF_EDGES)(
    "#given ref edge %s #when parsing author input #then the edge is accepted",
    (edge) => {
      // given
      const input = baseDraft({ refs: [{ to: TARGET_URN, edge }] })

      // when
      const parsed = atomicIntentAuthorInput.safeParse(input)

      // then
      expect(parsed.success).toBe(true)
    },
  )

  test.each(["motivates", "unknown", "blocked_by", "DEPENDS"])(
    "#given invalid ref edge %s #when parsing author input #then the input is rejected",
    (edge) => {
      // given
      const input = baseDraft({ refs: [{ to: TARGET_URN, edge }] })

      // when
      const parsed = atomicIntentAuthorInput.safeParse(input)

      // then
      expect(parsed.success).toBe(false)
    },
  )

  test.each([
    "site/src/pages/projects/[slug].astro",
    "src/(app)/page.tsx",
    "routes/$id.ts",
    "src/@types/env.d.ts",
    "src/foo+bar~1.ts",
  ])("#given framework route path %s #when parsing author input #then the path is accepted", (filePath) => {
    // given
    const input = baseDraft({
      tasks: [{ text: "Touch route file.", criteria: [1], files: [filePath] }],
    })

    // when
    const parsed = atomicIntentAuthorInput.safeParse(input)

    // then
    expect(parsed.success).toBe(true)
  })

  test.each([
    "",
    "../escape.ts",
    "src/../escape.ts",
    "/abs/path.ts",
    "-flag.ts",
    "src/{brace}.ts",
    "src/has space.ts",
    "src\\backslash.ts",
    'src/"quoted".ts',
    "src/'quoted'.ts",
    "src/line\nbreak.ts",
  ])("#given invalid task file path %j #when parsing author input #then the path is rejected", (filePath) => {
    // given
    const input = baseDraft({
      tasks: [{ text: "Touch invalid file.", criteria: [1], files: [filePath] }],
    })

    // when
    const parsed = atomicIntentAuthorInput.safeParse(input)

    // then
    expect(parsed.success).toBe(false)
  })
})

describe("authorAtomicIntent rollback", () => {
  test("#given intentUpdateBody fails and intentDelete succeeds #when authoring #then the draft is deleted and sideEffectsPossible is false", async () => {
    // given
    const draft = atomicIntentAuthorInput.parse(
      baseDraft({
        tasks: [{ text: "Update route.", criteria: [1], files: ["site/src/pages/projects/[slug].astro"] }],
        refs: [{ to: TARGET_URN, edge: "blockedBy" }],
      }),
    )
    const { client, requests } = makeClient(({ args }) => {
      switch (args[1]) {
        case "new":
          return exited(readFixture("intent-new.txt"))
        case "list":
          return exited(readFixture("intent-list-json.txt"))
        case "show":
          return exited(readFixture("intent-show.json"))
        case "update":
          return exited("", 128, "invalid directive body")
        case "delete":
          return exited(JSON.stringify({ deleted: true, id: INTENT_ID, intent_file: ".atomic/vault/intent.md" }))
        default:
          return exited("", 2, `unexpected ${args.join(" ")}`)
      }
    })

    // when
    const error = await authorAtomicIntent(client, call, draft).then(
      () => undefined,
      (reason: unknown) => reason,
    )

    // then
    expect(error).toBeInstanceOf(AtomicError)
    expect(error).toMatchObject({
      code: "command_failed",
      sideEffectsPossible: false,
      diagnostic: "invalid directive body",
    })
    expect(requests.map((r) => r.args.slice(0, 2))).toEqual([
      ["intent", "new"],
      ["intent", "list"],
      ["intent", "show"],
      ["intent", "update"],
      ["intent", "delete"],
    ])
    expect(requests.at(-1)?.args).toEqual(["intent", "delete", "--force", "--json", "--", INTENT_ID])
  })

  test("#given intentUpdateBody fails and rollback intentDelete also fails #when authoring #then sideEffectsPossible is true and orphaned ID is reported", async () => {
    // given
    const draft = atomicIntentAuthorInput.parse(baseDraft())
    const { client } = makeClient(({ args }) => {
      switch (args[1]) {
        case "new":
          return exited(readFixture("intent-new.txt"))
        case "list":
          return exited(readFixture("intent-list-json.txt"))
        case "show":
          return exited(readFixture("intent-show.json"))
        case "update":
          return exited("", 128, "body rejected")
        case "delete":
          return exited("", 128, "delete refused")
        default:
          return exited("", 2, `unexpected ${args.join(" ")}`)
      }
    })

    // when
    const error = await authorAtomicIntent(client, call, draft).then(
      () => undefined,
      (reason: unknown) => reason,
    )

    // then
    expect(error).toBeInstanceOf(AtomicError)
    expect(error).toMatchObject({
      code: "command_failed",
      sideEffectsPossible: true,
    })
    expect((error as AtomicError).message).toContain(INTENT_ID)
  })
})
