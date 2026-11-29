import { expect, test } from "bun:test"
import { AtomicCompletionBlocked, openAtomicWorkspaceCompletion } from "./workspace-completion"
import { workspaceFixture } from "./workspace-test-fixture"

test("given unrelated and unsettled work, completion refuses only the matching intent", async () => {
  const fixture = await workspaceFixture()
  try {
    const { intent, service } = fixture
    const { descriptor } = await fixture.prepare()
    await expect(service.completion.complete("other-intent", () => "closed")).resolves.toBe("closed")

    let closed = false
    await expect(
      service.completion.complete(intent, () => {
        closed = true
      }),
    ).rejects.toBeInstanceOf(AtomicCompletionBlocked)
    expect(closed).toBe(false)
    expect((await service.completion.inspect(intent)).blockers).toMatchObject([
      { id: descriptor.workspace_id, phase: "running" },
    ])
  } finally {
    await fixture.dispose()
  }
})

test("given a recorded override, a fresh reader honors it without mutating the workspace", async () => {
  const fixture = await workspaceFixture()
  try {
    const { intent, service, home, repository } = fixture
    const { descriptor } = await fixture.prepare()
    const blocker = await service.completion.inspect(intent)
    expect(await service.completion.approve(intent, blocker.revision, "lead")).toBe(true)

    const reopened = await openAtomicWorkspaceCompletion({ home, repository })
    await expect(reopened.complete(intent, () => "closed")).resolves.toBe("closed")
    expect(await service.load(descriptor.workspace_id)).toEqual(descriptor)
  } finally {
    await fixture.dispose()
  }
})

test("given an approval for running work, a subsequent stop requires a fresh approval or promotion", async () => {
  const fixture = await workspaceFixture()
  try {
    const { intent, service } = fixture
    const { descriptor } = await fixture.prepare()
    const prior = await service.completion.inspect(intent)
    expect(await service.completion.approve(intent, prior.revision, "lead")).toBe(true)

    await service.stop(descriptor.workspace_id, async () => undefined)

    expect(await service.completion.approve(intent, prior.revision, "lead")).toBe(false)
    await expect(service.completion.complete(intent, () => "closed")).rejects.toBeInstanceOf(AtomicCompletionBlocked)
    expect(await service.promote(descriptor.workspace_id)).toMatchObject({ kind: "promoted" })
    await expect(service.completion.complete(intent, () => "closed")).resolves.toBe("closed")
  } finally {
    await fixture.dispose()
  }
})
