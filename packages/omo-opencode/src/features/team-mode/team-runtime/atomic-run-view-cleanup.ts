import { readFile, rm, stat } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import { createAtomicRecordingGuard, workspaceCommands } from "@oh-my-opencode/atomic-core"
import type { ActiveAtomicRuntime } from "../../atomic/runtime"

const RUN_ID_PATTERN = /^[a-zA-Z0-9_-]{1,128}$/

async function pathExists(target: string): Promise<boolean> {
  try {
    await stat(target)
    return true
  } catch {
    return false
  }
}

export async function cleanupAtomicRunView(
  runtime: Pick<ActiveAtomicRuntime, "ready" | "settings">,
  runId: string,
  options?: { readonly home?: string },
): Promise<void> {
  if (!RUN_ID_PATTERN.test(runId)) return
  const { client, repositoryRoot } = runtime.ready
  const guard = await createAtomicRecordingGuard({
    client,
    home: options?.home ?? homedir(),
    repository: repositoryRoot,
    sandboxRoot: runtime.settings.isolation.sandbox_root,
  })
  const view = `omo-run-${runId}`
  const base = join(guard.store.roots.sandboxes, view)
  const tree = join(base, "tree")
  const file = join(base, "run.json")
  const release = await guard.acquire({ timeoutMs: runtime.settings.isolation.timeout_ms })
  try {
    if (!(await pathExists(base))) return
    let run: { id?: unknown; lead?: unknown; settling?: unknown } | undefined
    try {
      run = JSON.parse(await readFile(file, "utf8")) as { id?: unknown; lead?: unknown; settling?: unknown }
    } catch {
      return
    }
    if (run?.id !== runId || typeof run.lead !== "string" || run.settling !== undefined) return
    const treeExists = await pathExists(tree)
    if (treeExists) {
      let marker: { canonical?: unknown; view?: unknown } | undefined
      try {
        marker = JSON.parse(await readFile(join(tree, ".atomic-sandbox"), "utf8")) as {
          canonical?: unknown
          view?: unknown
        }
      } catch {
        return
      }
      if (marker?.canonical !== repositoryRoot || marker.view !== view) return
    }
    const listing = await client.viewList({ cwd: repositoryRoot })
    if (listing.repository_root !== repositoryRoot || listing.current_view === view) return
    const entry = listing.views.find((candidate) => candidate.name === view)
    if (entry !== undefined) {
      if (entry.scope !== "draft" || entry.parent !== run.lead) return
      if (treeExists) {
        const status = await client.status({ cwd: tree })
        if (status.view === view) {
          await client[workspaceCommands].discardSandboxView({ cwd: tree, view: run.lead })
        }
      }
      await client[workspaceCommands].viewDelete({ cwd: repositoryRoot, view })
    }
    await rm(base, { recursive: true, force: true })
  } finally {
    release()
  }
}
