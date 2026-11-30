import { afterEach, beforeEach, expect, test } from "bun:test"
import { mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { readFixture } from "./__fixtures__/replay-spawn"
import { promoteWorkspace } from "./promotion"
import { workspaceRoots } from "./workspace-paths"
import { openWorkspaceStore } from "./workspace-store"
import { workspaceFixture } from "./workspace-test-fixture"

let fixture: Awaited<ReturnType<typeof workspaceFixture>>
beforeEach(async () => {
  fixture = await workspaceFixture()
})
afterEach(async () => {
  await fixture.dispose()
})

async function settledMember() {
  const { descriptor } = await fixture.prepare()
  const id = descriptor.workspace_id
  await fixture.writeChange(id)
  return fixture.service.stop(id, async () => undefined)
}

async function disjointMembers() {
  await writeFile(join(fixture.repository, "turn.txt"), "first\nmiddle\nlast\n")
  const { descriptor: first } = await fixture.prepare("first")
  const { descriptor: last } = await fixture.prepare("last")
  await fixture.recordLine(first.workspace_id, 0, "first edit")
  await fixture.recordLine(last.workspace_id, 2, "last edit")
  await fixture.service.stop(first.workspace_id, async () => undefined)
  await fixture.service.stop(last.workspace_id, async () => undefined)
  expect((await fixture.service.promote(first.workspace_id)).kind).toBe("promoted")
  return last
}

test.each([
  ["builtin_conforming", false, "conforming", "promoted", 1],
  ["builtin_violating", false, "violating", "publication_blocked", 0],
  ["custom_conforming", true, "conforming", "promoted", 1],
  ["custom_violating", true, "violating", "publication_blocked", 0],
] as const)(
  "handles %s publication policy (custom shapes=%s) as %s",
  async (_label, customShapes, publication, kind, inserted) => {
    // given
    const member = await settledMember()
    if (customShapes) {
      await mkdir(join(fixture.repository, ".atomic", "shapes"), { recursive: true })
    }
    fixture.faults.publication = publication

    // when
    const result = await fixture.service.promote(member.workspace_id)

    // then
    expect(result.kind).toBe(kind)
    expect(fixture.validations).toEqual([{ cwd: member.sandbox_dir, reviews: 2 }])
    expect(fixture.insertCount()).toBe(inserted)
    if (publication === "violating") {
      const report = JSON.parse(readFixture("query-validate-publication-violation-json.txt"))
      expect(result).toMatchObject({ violations: report.results, report, descriptor: { phase: "stopped" } })
      await expect(stat(join(fixture.repository, "turn.txt"))).rejects.toMatchObject({ code: "ENOENT" })
      expect(await readFile(join(member.sandbox_dir, "turn.txt"), "utf8")).toBe("synthetic fixture\n")
    }
  },
)

test("promotes disjoint changes to the same file from two sandboxes", async () => {
  // given
  const last = await disjointMembers()
  // when
  const result = await fixture.service.promote(last.workspace_id)
  // then
  expect(result.kind).toBe("promoted")
  expect(await readFile(join(fixture.repository, "turn.txt"), "utf8")).toBe("first edit\nmiddle\nlast edit\n")
})

test("does not mistake an unrecorded edit after stop for a projected sibling change", async () => {
  // given
  const last = await disjointMembers()
  await writeFile(join(last.sandbox_dir, "turn.txt"), "first\nunrecorded\nlast edit\n")
  // when
  await expect(fixture.service.promote(last.workspace_id)).rejects.toMatchObject({ code: "invalid_input" })
  // then
  expect(fixture.insertCount()).toBe(1)
  expect(await readFile(join(last.sandbox_dir, "turn.txt"), "utf8")).toBe("first\nunrecorded\nlast edit\n")
})

for (const fault of ["orphan", "unknown", "final-only"] as const) {
  test(`blocks ${fault} triage without mutating either workspace`, async () => {
    // given
    const member = await settledMember()
    if (fault === "orphan") fixture.faults.orphan = true
    if (fault === "unknown") fixture.faults.verdict = "passes-in-a-future-version"
    if (fault === "final-only") fixture.faults.finalVerdict = "blocked"
    // when
    const result = await fixture.service.promote(member.workspace_id)
    // then
    expect(result.kind).toBe("blocked")
    expect(fixture.insertCount()).toBe(0)
    await expect(stat(join(fixture.repository, "turn.txt"))).rejects.toMatchObject({ code: "ENOENT" })
    expect(await readFile(join(member.sandbox_dir, "turn.txt"), "utf8")).toBe("synthetic fixture\n")
  })
}

for (const fault of ["conflict", "conflict-output", "timeout", "missing-hash", "wrong-file"]) {
  test(`retains both views and forbids automatic retry after ${fault}`, async () => {
    // given
    const { workspace_id: id, sandbox_dir: tree } = await settledMember()
    fixture.faults.insert = fault
    // when
    await expect(fixture.service.promote(id)).rejects.toMatchObject({ code: "operation_indeterminate" })
    // then
    expect((await fixture.service.load(id)).phase).toBe("indeterminate")
    expect(await readFile(join(tree, "turn.txt"), "utf8")).toBe("synthetic fixture\n")
    expect([...fixture.branches.keys()]).toEqual(["dev", id])
    await expect(fixture.service.promote(id)).rejects.toMatchObject({ code: "invalid_input" })
    expect(fixture.insertCount()).toBe(1)
  })
}

test.each([
  ["reviewed", "promoted", 1],
  ["unreviewed", "blocked", 0],
] as const)("handles %s closure additions as %s", async (closure, kind, inserted) => {
  // given
  const member = await settledMember()
  fixture.faults.closure = closure
  // when
  const result = await fixture.service.promote(member.workspace_id)
  // then
  expect(result.kind).toBe(kind)
  expect(fixture.insertCount()).toBe(inserted)
})

test("rejects an unsettled workspace without affecting completed or later workspaces", async () => {
  // given
  const first = await settledMember()
  const { descriptor: running } = await fixture.prepare("next")
  const last = await settledMember()
  const { client, home, repository } = fixture
  const store = await openWorkspaceStore(await workspaceRoots({ home, repository }))
  expect((await promoteWorkspace({ client, store, invalidate: () => undefined }, first)).kind).toBe("promoted")
  // when
  await expect(fixture.service.promote(running.workspace_id)).rejects.toMatchObject({ code: "invalid_input" })
  // then
  expect((await fixture.service.load(first.workspace_id)).phase).toBe("promoted")
  expect((await fixture.service.load(last.workspace_id)).phase).toBe("stopped")
  expect(await readFile(join(fixture.repository, "turn.txt"), "utf8")).toBe("synthetic fixture\n")
})

test("interrupted insertion blocks a later cooperating promotion", async () => {
  // given
  const first = await settledMember()
  const next = await settledMember()
  const stateRoot = join(fixture.home, ".omo", "atomic", "state")
  const [key] = await readdir(stateRoot)
  if (!key) throw new Error("Missing repository state")
  await writeFile(join(stateRoot, key, `${first.workspace_id}.json`), JSON.stringify({ ...first, phase: "promoting" }))
  // when
  await expect(fixture.service.promote(next.workspace_id)).rejects.toMatchObject({ code: "operation_indeterminate" })
  // then
  expect(fixture.insertCount()).toBe(0)
})
