import { afterEach, beforeEach, expect, test } from "bun:test"
import { readFile, readdir, stat, writeFile } from "node:fs/promises"
import { join } from "node:path"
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

for (const fault of ["conflict", "timeout", "missing-hash", "wrong-file"]) {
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

test("roster reports completed members and stops before later admissions", async () => {
  // given
  const first = await settledMember()
  const { descriptor: running } = await fixture.prepare("next")
  const last = await settledMember()
  // when
  const result = await fixture.service.promoteRoster([first.workspace_id, running.workspace_id, last.workspace_id])
  // then
  expect(result).toMatchObject({ promoted: [first.workspace_id], failed: { id: running.workspace_id } })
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
