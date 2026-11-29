import { join } from "node:path"
import * as z from "zod"
import { createAtomicMutationLock } from "./mutation-lock"
import type { AtomicWorkspaceDescriptor } from "./workspace-descriptor"
import { absent, digest, workspaceRoots } from "./workspace-paths"
import { openWorkspaceStore, readWorkspaceFile, writeDurable, type WorkspaceStore } from "./workspace-store"

const unsettled = new Set<AtomicWorkspaceDescriptor["phase"]>([
  "allocating",
  "created",
  "running",
  "stopped",
  "reviewing",
  "promoting",
  "retained",
  "indeterminate",
])

const Approval = z.strictObject({
  intent: z.string(),
  revision: z.string(),
  session: z.string().min(1),
  approvedAt: z.iso.datetime(),
})

type Blocker = {
  readonly id: string
  readonly phase: AtomicWorkspaceDescriptor["phase"]
  readonly triageCode?: string
  readonly triageAction?: string
  readonly next: string
}

export type AtomicCompletionStatus = {
  readonly intent: string
  readonly revision: string
  readonly blockers: readonly Blocker[]
  readonly overridden: boolean
}

export const atomicCompletionOverrideCommand = "atomic-completion-override"

function formatAtomicCompletionOverride(status: AtomicCompletionStatus): string {
  return `/${atomicCompletionOverrideCommand} ${status.intent} ${status.revision}`
}

export function parseAtomicCompletionOverride(args: string) {
  const [intent, revision, extra] = args.trim().split(/\s+/)
  return intent && revision && /^[0-9a-f]{64}$/.test(revision) && !extra ? { intent, revision } : undefined
}

export async function openAtomicWorkspaceCompletion(binding: { readonly home: string; readonly repository: string }) {
  const store = await openWorkspaceStore(await workspaceRoots(binding))
  const acquire = await createAtomicMutationLock(binding)
  return createWorkspaceCompletion(store, async (operation) => {
    const release = await acquire({ timeoutMs: 5000 })
    try {
      return await operation()
    } finally {
      release()
    }
  })
}

function promoteCommand(item: AtomicWorkspaceDescriptor): string {
  return `atomic_workspace(${JSON.stringify({ operation: "promote", workspace_id: item.workspace_id })})`
}

function triageAction(item: AtomicWorkspaceDescriptor): string | undefined {
  if (!item.triage_code) return undefined
  if (item.triage_review_target) {
    return `atomic intent new 'Review ${item.triage_review_target}' --review ${item.triage_review_target}`
  }
  const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`
  return `atomic triage review ${quote(item.view)} --into ${quote(item.target_view)} --walkthrough`
}

function nextAction(item: AtomicWorkspaceDescriptor): string {
  if (item.phase === "indeterminate" || item.phase === "promoting" || item.pending_adoption) {
    return "No automatic workspace recovery; use a human completion override to leave the workspace untouched."
  }
  const review = triageAction(item)
  if (review) {
    return item.triage_review_target
      ? `An independent reviewer must complete and attest a review. Start it with: ${review}`
      : `Inspect the review and resolve its finding before retrying: ${review}`
  }
  if (item.run_id) return "Let the owning run finish integrating this child."
  return item.phase === "stopped"
    ? promoteCommand(item)
    : `Once the child has stopped cleanly and its recording has drained: ${promoteCommand(item)}`
}

export function summarizeAtomicCompletion(status: AtomicCompletionStatus, intentStatus?: string) {
  const retained = status.blockers.filter((item) => item.phase === "retained").length
  const indeterminate = status.blockers.filter(
    (item) => item.phase === "indeterminate" || item.phase === "promoting",
  ).length
  const active = status.blockers.find((item) => item.triageCode) ?? status.blockers[0]
  return {
    intent: status.intent,
    status: intentStatus ?? "unknown",
    retained,
    indeterminate,
    ...(active
      ? {
          blocker: active.triageCode ?? active.phase,
          ...(active.triageAction ? { reviewAction: active.triageAction } : {}),
          ...(active.phase === "indeterminate" || active.phase === "promoting"
            ? { overrideCommand: formatAtomicCompletionOverride(status) }
            : {}),
        }
      : {}),
    overridden: status.overridden,
  }
}

export class AtomicCompletionBlocked extends Error {
  constructor(readonly status: AtomicCompletionStatus) {
    super(
      [
        `Atomic intent ${status.intent} cannot complete while these workspaces are unsettled:`,
        ...status.blockers.map(
          (item) => `- ${item.id} (${item.phase}${item.triageCode ? `, ${item.triageCode}` : ""}): ${item.next}`,
        ),
        `To complete without settling these workspaces, the user can run: ${formatAtomicCompletionOverride(status)}`,
      ].join("\n"),
    )
    this.name = "AtomicCompletionBlocked"
  }
}

export function createWorkspaceCompletion(
  store: WorkspaceStore,
  locked: <T>(operation: () => Promise<T>) => Promise<T>,
) {
  const path = (intent: string) => join(store.roots.state, `completion-${digest(intent)}.json`)

  async function inspect(intent: string): Promise<AtomicCompletionStatus> {
    const items: AtomicWorkspaceDescriptor[] = []
    for (const id of await store.ids()) {
      const item = await store.load(id)
      if (item.work_item === intent && (unsettled.has(item.phase) || item.pending_adoption)) items.push(item)
    }
    // Pin approval to all blockers and their current durable state, including lifecycle and insertion evidence.
    const revision = digest(JSON.stringify(items))
    const blockers = items.map((item) => {
      const action = triageAction(item)
      return {
        id: item.workspace_id,
        phase: item.phase,
        ...(item.triage_code ? { triageCode: item.triage_code } : {}),
        ...(action ? { triageAction: action } : {}),
        next: nextAction(item),
      }
    })
    let overridden = false
    if (blockers.length !== 0) {
      try {
        const approval = Approval.parse(JSON.parse(await readWorkspaceFile(path(intent))))
        overridden = approval.intent === intent && approval.revision === revision
      } catch (error) {
        if (!absent(error)) throw error
      }
    }
    return { intent, revision, blockers, overridden }
  }

  return {
    inspect,
    approve(intent: string, revision: string, session: string): Promise<boolean> {
      return locked(async () => {
        const status = await inspect(intent)
        if (status.blockers.length === 0 || status.revision !== revision) return false
        await writeDurable(
          path(intent),
          Approval.parse({ intent, revision, session, approvedAt: new Date().toISOString() }),
        )
        return true
      })
    },
    complete<T>(intent: string, commit: () => T | Promise<T>): Promise<T> {
      return locked(async () => {
        const status = await inspect(intent)
        if (status.blockers.length !== 0 && !status.overridden) {
          throw new AtomicCompletionBlocked(status)
        }
        return commit()
      })
    },
  }
}
