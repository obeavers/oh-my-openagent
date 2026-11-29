import { expect, test } from "bun:test"
import { workspaceFixture } from "../../../../atomic-core/src/workspace-test-fixture"
import { workspaceRecordingReceipt } from "./workspace-recording-receipt"

test("requires an exact stopped-session receipt and a clean Atomic observation", async () => {
  // given
  const fixture = await workspaceFixture()
  try {
    const { descriptor } = await fixture.prepare()
    const receipt = workspaceRecordingReceipt(fixture.client, descriptor)
    const verify = (session: string) => receipt.verify(session, async () => undefined)
    await expect(verify("worker")).rejects.toThrow()
    // when
    await receipt.issue("worker")
    // then
    await expect(verify("worker")).resolves.toMatchObject({ sessionId: "worker" })
    await expect(verify("other-worker")).rejects.toThrow("does not match")
    await expect(
      receipt.verify("worker", async () => {
        throw new Error("recorder still live")
      }),
    ).rejects.toThrow("recorder still live")
    fixture.faults.dirty = true
    await expect(verify("worker")).rejects.toThrow("not clean")
    receipt.invalidate()
    fixture.faults.dirty = false
    await expect(verify("worker")).rejects.toThrow()
  } finally {
    await fixture.dispose()
  }
})
