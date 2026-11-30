import { afterEach, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { createReplaySpawn, exited } from "./__fixtures__/replay-spawn"
import { createAtomicClient } from "./client"
import {
  applyDistillation,
  distillationContentHash,
  distillationLedger,
  isPrivateMemoryPath,
  planDistillation,
  type DistillationLedgerEntry,
} from "./distillation"
import type { AtomicSpawnRequest } from "./process"

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const KEPT = "01m8kep7yng6e0x8b1mgc0xya1"
const CHANGED = "01m8kep7yng6e0x8b1mgc0xya2"
const GONE = "01m8kep7yng6e0x8b1mgc0xya3"
const ids = ["01m8kepr8scmh59aetkdb4qsc1", "01m8kepr8scmh59aetkdb4qsc2"]

function entry(path: string, memoryId: string, text: string): DistillationLedgerEntry {
  return { path, memory_id: memoryId, content_hash: distillationContentHash(text), status: "active", moved_at: "t0" }
}

function memoryFile(repository: string, id: string, status = "active") {
  const dir = join(repository, ".vault", "memory")
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, `${id}.md`), `---\nmemoryKind: context\nstatus: ${status}\nuid: ${id}\n---\nbody\n`)
}

function statusOf(repository: string, id: string): string {
  return /^status: (.*)$/m.exec(readFileSync(join(repository, ".vault", "memory", `${id}.md`), "utf8"))?.[1] ?? ""
}

test("#given project notes, a private note and earlier moves #when planning #then each note gets one lifecycle action", () => {
  const ledger = [
    entry("notes/kept.md", KEPT, "same"),
    entry("notes/changed.md", CHANGED, "old"),
    entry("notes/gone.md", GONE, "x"),
  ]
  const plan = planDistillation(
    [
      { path: "notes/new.md", text: "fresh", kind: "decision" },
      { path: "people/oliver.md", text: "private" },
      { path: "system/human.md", text: "private" },
      { path: "notes/kept.md", text: "same" },
      { path: "notes/changed.md", text: "new" },
    ],
    ledger,
    { intentId: "PIMO-7" },
  )

  expect(plan.intentId).toBe("PIMO-7")
  expect(
    plan.actions.map((action) => [
      action.kind,
      "path" in action ? action.path : "candidate" in action ? action.candidate.path : action.previous.path,
    ]),
  ).toEqual([
    ["create", "notes/new.md"],
    ["skip_private", "people/oliver.md"],
    ["skip_private", "system/human.md"],
    ["keep", "notes/kept.md"],
    ["supersede", "notes/changed.md"],
    ["retract", "notes/gone.md"],
  ])
  expect(plan.actions.find((action) => action.kind === "create")).toMatchObject({ memoryKind: "decision" })
  expect(["reference/self/observations.md", "system", "./people/x.md"].map(isPrivateMemoryPath)).toEqual([
    true,
    true,
    true,
  ])
  expect(["notes/atomic.md", "reference/decisions.md"].map(isPrivateMemoryPath)).toEqual([false, false])
})

test("#given private paths spelled with dot segments #when classified #then each stays private", () => {
  // given
  const spellings = [
    "././system/a.md",
    "notes/../people/x.md",
    "../system/a.md",
    "//reference/self/o.md",
    ".\\.\\people\\x.md",
  ]

  // when
  const verdicts = spellings.map(isPrivateMemoryPath)

  // then
  expect(verdicts).toEqual([true, true, true, true, true])
  expect(isPrivateMemoryPath("notes/./atomic.md")).toBe(false)
})

test("#given a plan with every action kind #when applied #then only project text reaches the vault and every move is recorded", async () => {
  const repository = mkdtempSync(join(tmpdir(), "omo-distill-"))
  roots.push(repository)
  for (const id of [KEPT, CHANGED, GONE]) memoryFile(repository, id)
  let created = 0
  const replay = createReplaySpawn(({ args }: AtomicSpawnRequest) => {
    if (args[1] === "new") return exited(JSON.stringify({ file: "x", id: ids[created++], kind: "context" }))
    if (args[1] === "attest") return exited("conforms: yes\n")
    if (args[0] === "vault" && args[1] === "sync") return exited("Synced 1 vault file(s).\n")
    if (args[1] === "show") {
      const id = args.at(-1) ?? ""
      return exited(
        JSON.stringify({
          "@id": `urn:atomic:memory:${id}`,
          "@type": "Memory",
          memoryKind: "context",
          status: statusOf(repository, id),
          text: "body",
        }),
      )
    }
    return exited("", 4, "unexpected operation")
  })
  const client = createAtomicClient({
    executable: "atomic",
    environment: {},
    version: { major: 0, minor: 22, patch: 1, text: "0.22.1" },
    spawn: replay.spawn,
  })
  const state = mkdtempSync(join(tmpdir(), "omo-distill-state-"))
  roots.push(state)
  const ledger = distillationLedger(repository, { XDG_STATE_HOME: state })
  await ledger.write([
    entry("notes/kept.md", KEPT, "same"),
    entry("notes/changed.md", CHANGED, "old"),
    entry("notes/gone.md", GONE, "x"),
  ])
  const plan = planDistillation(
    [
      { path: "notes/new.md", text: "fresh project fact" },
      { path: "people/oliver.md", text: "PRIVATE PERSON FACT" },
      { path: "notes/kept.md", text: "same" },
      { path: "notes/changed.md", text: "new" },
    ],
    await ledger.read(),
    { intentId: "PIMO-7" },
  )

  const report = await applyDistillation(plan, { client, cwd: repository, repository, ledger, now: () => "t1" })

  const news = replay.requests.filter((request) => request.args[1] === "new").map((request) => request.args)
  expect(news).toHaveLength(2)
  expect(news.flat().some((arg) => arg.includes("PRIVATE PERSON FACT"))).toBe(false)
  expect(news[0]).toContain("--derived-from=urn:atomic:intent:PIMO-7")
  expect(news[1]).toContain(`--derived-from=urn:atomic:intent:PIMO-7,urn:atomic:memory:${CHANGED}`)
  expect(statusOf(repository, CHANGED)).toBe("superseded")
  expect(statusOf(repository, GONE)).toBe("retracted")
  expect(statusOf(repository, KEPT)).toBe("active")
  expect(report).toEqual({
    kept: 1,
    skipped_private: ["people/oliver.md"],
    moves: [
      { path: "notes/new.md", memory_id: ids[0], status: "active" },
      { path: "notes/changed.md", memory_id: ids[1], status: "active", previous_memory_id: CHANGED },
      { path: "notes/changed.md", memory_id: CHANGED, status: "superseded" },
      { path: "notes/gone.md", memory_id: GONE, status: "retracted" },
    ],
  })
  const recorded = await ledger.read()
  expect(
    recorded.map(({ path, memory_id, status, superseded_by }) => [path, memory_id, status, superseded_by]),
  ).toEqual([
    ["notes/kept.md", KEPT, "active", undefined],
    ["notes/changed.md", CHANGED, "superseded", ids[1]],
    ["notes/gone.md", GONE, "retracted", undefined],
    ["notes/new.md", ids[0], "active", undefined],
    ["notes/changed.md", ids[1], "active", undefined],
  ])
  expect(recorded.filter((item) => item.status === "active").map((item) => item.intent_id)).toEqual([
    undefined,
    "PIMO-7",
    "PIMO-7",
  ])
})

test("#given a non-conforming memoryAttest verdict #when applying distillation #then review_blocked is thrown and the ledger is not updated", async () => {
  // given
  const repository = mkdtempSync(join(tmpdir(), "omo-distill-blocked-"))
  roots.push(repository)
  const replay = createReplaySpawn(({ args }: AtomicSpawnRequest) => {
    if (args[1] === "new") return exited(JSON.stringify({ file: "x", id: ids[0], kind: "context" }))
    if (args[1] === "attest") return exited("conforms: no (1 violation(s))\n  ✗ [MemoryShape] missing proof\n")
    return exited("", 4, "unexpected operation")
  })
  const client = createAtomicClient({
    executable: "atomic",
    environment: {},
    version: { major: 0, minor: 22, patch: 1, text: "0.22.1" },
    spawn: replay.spawn,
  })
  const state = mkdtempSync(join(tmpdir(), "omo-distill-blocked-state-"))
  roots.push(state)
  const ledger = distillationLedger(repository, { XDG_STATE_HOME: state })
  const plan = planDistillation([{ path: "notes/bad.md", text: "needs proof" }], [])

  // when / then
  await expect(applyDistillation(plan, { client, cwd: repository, repository, ledger })).rejects.toMatchObject({
    code: "review_blocked",
    sideEffectsPossible: true,
  })
  expect(await ledger.read()).toEqual([])
})

test("#given win32 platform #when creating distillationLedger without XDG_STATE_HOME #then LOCALAPPDATA and USERPROFILE are used", async () => {
  // given
  const base = mkdtempSync(join(tmpdir(), "omo-distill-win-"))
  roots.push(base)
  const localAppData = join(base, "local-app-data")
  const userProfile = join(base, "user-profile")

  // when
  const viaLocal = distillationLedger("/repo-a", { LOCALAPPDATA: localAppData }, "win32")
  await viaLocal.write([entry("notes/a.md", KEPT, "a")])
  const viaProfile = distillationLedger("/repo-b", { USERPROFILE: userProfile }, "win32")
  await viaProfile.write([entry("notes/b.md", CHANGED, "b")])

  // then
  expect(await viaLocal.read()).toHaveLength(1)
  expect(await viaProfile.read()).toHaveLength(1)
  const expectedLocal = distillationLedger("/repo-a", { XDG_STATE_HOME: localAppData }, "linux")
  expect(await expectedLocal.read()).toHaveLength(1)
  const expectedProfile = distillationLedger(
    "/repo-b",
    { XDG_STATE_HOME: join(userProfile, "AppData", "Local") },
    "linux",
  )
  expect(await expectedProfile.read()).toHaveLength(1)
})
