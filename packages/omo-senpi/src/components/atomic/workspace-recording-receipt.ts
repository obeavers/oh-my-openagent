import { rmSync } from "node:fs"
import { readFile, rename, rm, writeFile } from "node:fs/promises"
import { randomUUID } from "node:crypto"
import { join } from "node:path"
import type { AtomicClient, AtomicWorkspaceDescriptor } from "@oh-my-opencode/atomic-core"
import * as z from "zod"

const ReceiptSchema = z.strictObject({
  version: z.literal(1),
  workspaceId: z.string(),
  lifecycleRunId: z.string(),
  sessionId: z.string().min(1),
  recorderPid: z.number().int().positive(),
  launcherPid: z.number().int().positive(),
  state: z.string(),
})

export function workspaceRecordingReceipt(client: AtomicClient, workspace: AtomicWorkspaceDescriptor) {
  const path = join(workspace.base_dir, "senpi-recording-receipt.json")
  const launcherPid = process.ppid
  let revision = 0
  async function observation(signal?: AbortSignal) {
    const status = await client.status({ cwd: workspace.sandbox_dir, signal })
    if (
      !status.clean ||
      status.entries.length !== 0 ||
      status.repository_root !== workspace.sandbox_dir ||
      status.view !== workspace.view ||
      workspace.lifecycle_run_id === undefined
    ) {
      throw new Error("Atomic member sandbox is not clean and bound to its workspace.")
    }
    return { workspaceId: workspace.workspace_id, lifecycleRunId: workspace.lifecycle_run_id, state: status.state }
  }
  return {
    invalidate() {
      revision++
      rmSync(path, { force: true })
    },
    async issue(sessionId: string, signal?: AbortSignal) {
      const observedRevision = revision
      const observed = await observation(signal)
      signal?.throwIfAborted()
      const bytes = JSON.stringify({ version: 1, ...observed, sessionId, recorderPid: process.pid, launcherPid })
      if (revision !== observedRevision) return
      const temporary = `${path}.${randomUUID()}`
      try {
        await writeFile(temporary, bytes, { mode: 0o600, flag: "wx" })
        signal?.throwIfAborted()
        if (revision === observedRevision) await rename(temporary, path)
        else await rm(temporary)
        if (revision !== observedRevision) rmSync(path, { force: true })
      } catch (error) {
        await rm(temporary, { force: true })
        throw error
      }
    },
    async verify(sessionId: string | undefined, verifyRecorderStopped: (pid: number) => Promise<void>) {
      const receipt = ReceiptSchema.parse(JSON.parse(await readFile(path, "utf8")))
      const child = workspace.owner.child
      const processMatches =
        child?.kind === "process" && (child.pid === receipt.recorderPid || child.pid === receipt.launcherPid)
      const identityMatches =
        sessionId === undefined
          ? processMatches
          : sessionId === receipt.sessionId && (child?.kind !== "process" || processMatches)
      if (
        !identityMatches ||
        receipt.workspaceId !== workspace.workspace_id ||
        receipt.lifecycleRunId !== workspace.lifecycle_run_id
      ) {
        throw new Error("Atomic member recording receipt does not match the stopped session and clean state.")
      }
      await verifyRecorderStopped(receipt.recorderPid)
      if (receipt.state !== (await observation()).state) {
        throw new Error("Atomic member workspace changed after its recording receipt.")
      }
      return receipt
    },
  }
}
