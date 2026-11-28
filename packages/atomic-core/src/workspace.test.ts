import { afterEach, beforeEach, expect, test } from "bun:test"
import { readFile, readdir, rename, stat, symlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { createAtomicMutationLock } from "./mutation-lock"
import { digest } from "./workspace-paths"
import { workspaceFixture } from "./workspace-test-fixture"

let fixture: Awaited<ReturnType<typeof workspaceFixture>>
beforeEach(async () => { fixture = await workspaceFixture() })
afterEach(async () => { await fixture.dispose() })

const state = () => join(fixture.home, ".omo", "atomic", "state", digest(fixture.repository))
const stop = (id: string) => fixture.service.stop(id, async () => undefined)

test("refuses a dirty input before allocating a sandbox or descriptor", async () => {
  // given
  fixture.faults.dirty = true
  // when
  await expect(fixture.prepare()).rejects.toMatchObject({ code: "invalid_input" })
  // then
  expect(await readdir(state())).toEqual(["journal"])
  expect(fixture.ids()).toEqual([])
})

for (const [fault, phase] of [["failCreate", "allocating"], ["badMarker", "allocating"], ["failBegin", "created"]] as const) {
  test(`persists ${phase} when ${fault} interrupts admission`, async () => {
    // given
    fixture.faults[fault] = true
    // when
    await expect(fixture.prepare()).rejects.toBeInstanceOf(Error)
    // then
    const [file] = (await readdir(state())).filter((entry) => entry.endsWith(".json"))
    if (file === undefined) throw new Error("Expected a recoverable descriptor")
    const descriptor = await fixture.service.load(file.slice(0, -5))
    expect(descriptor.phase).toBe(phase)
    expect(descriptor.lifecycle_run_id).toBeUndefined()
  })
}

test("locks independently attached services to the same canonical repository", async () => {
  // given
  const acquire = await createAtomicMutationLock({ home: fixture.home, repository: fixture.repository })
  const release = await acquire({ timeoutMs: 100 })
  // when
  try {
    await expect(fixture.service.acquireRecordingLock({
      checkout: fixture.repository, timeoutMs: 20, signal: AbortSignal.timeout(500),
    })).rejects.toMatchObject({ code: "lock_timeout" })
  } finally {
    release()
  }
  // then
  const unlocked = await acquire({ timeoutMs: 100 })
  unlocked()
})

for (const owner of ["unknown", "dead"] as const) {
  test(`retains unpromoted changes after owner liveness becomes ${owner}`, async () => {
    // given
    const { descriptor } = await fixture.prepare()
    const id = descriptor.workspace_id
    await fixture.writeChange(id)
    await stop(id)
    fixture.faults.owner = owner
    // when
    const result = await fixture.service.sweep()
    // then
    expect(result).toEqual([{ kind: "retained", workspaceId: id, reason: owner === "dead" ? "unpromoted_changes" : "owner_unknown" }])
    expect(await readFile(join(descriptor.sandbox_dir, "turn.txt"), "utf8")).toBe("synthetic fixture\n")
  })
}

test("an expired lifecycle with a dead owner does not authorize deleting its recorded work", async () => {
  // given
  const { descriptor } = await fixture.prepare()
  const id = descriptor.workspace_id
  await fixture.writeChange(id)
  fixture.faults.owner = "dead"
  fixture.faults.leaseExpired = true
  // when
  const result = await fixture.service.sweep()
  // then
  expect(result).toEqual([{ kind: "retained", workspaceId: id, reason: "lifecycle_not_ended" }])
  expect(fixture.ids()).toEqual([id])
  expect(await readFile(join(descriptor.sandbox_dir, "turn.txt"), "utf8")).toBe("synthetic fixture\n")
})

for (const tampering of ["symlink", "forged descriptor", "foreign host"] as const) {
  test(`refuses cleanup when ownership evidence is a ${tampering}`, async () => {
    // given
    const { descriptor } = await fixture.prepare()
    const id = descriptor.workspace_id
    await stop(id)
    fixture.faults.owner = "dead"
    const file = join(state(), `${id}.json`)
    const saved = await fixture.service.load(id)
    if (tampering === "symlink") {
      await rename(descriptor.sandbox_dir, `${descriptor.sandbox_dir}-saved`)
      await symlink(fixture.repository, descriptor.sandbox_dir)
    } else if (tampering === "forged descriptor") {
      await writeFile(file, JSON.stringify({ ...saved, sandbox_dir: fixture.repository }))
    } else {
      const markerFile = join(descriptor.base_dir, ".omo-isolation-owner.json")
      const marker = JSON.parse(await readFile(markerFile, "utf8"))
      const foreign = JSON.stringify({ ...marker, hostname: "foreign-host.invalid" })
      await writeFile(markerFile, foreign)
      await writeFile(file, JSON.stringify({ ...saved, owner_marker_hash: digest(foreign) }))
    }
    // when
    const result = await fixture.service.sweep()
    // then
    expect(result[0]?.kind).toBe("retained")
    expect(fixture.ids()).toEqual([id])
    expect((await stat(fixture.repository)).isDirectory()).toBe(true)
  })
}

test("resumes only the owned view deletion after the verified tree was removed", async () => {
  // given
  const { descriptor } = await fixture.prepare()
  const id = descriptor.workspace_id
  await stop(id)
  fixture.faults.owner = "dead"
  fixture.faults.failDelete = true
  expect((await fixture.service.cleanup(id)).kind).toBe("retained")
  expect((await fixture.service.load(id)).phase).toBe("cleanup_pending")
  await expect(stat(descriptor.sandbox_dir)).rejects.toMatchObject({ code: "ENOENT" })
  fixture.faults.failDelete = false
  // when
  const result = await fixture.service.cleanup(id)
  // then
  expect(result).toMatchObject({ kind: "cleaned", descriptor: { phase: "cleaned" } })
  expect(fixture.ids()).toEqual([])
})
