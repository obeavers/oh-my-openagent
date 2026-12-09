import type { OwnerProbe } from "@oh-my-opencode/isolation-core/owner"
import { randomUUID } from "node:crypto"
import { lstat, readdir, rm } from "node:fs/promises"
import { join } from "node:path"
import * as z from "zod"
import type { AtomicClient } from "./client"
import { workspaceCommands } from "./client-workspace"
import { RunRecordSchema } from "./run-view"
import type { AtomicWorkspaceDescriptor } from "./workspace-descriptor"
import { workspaceLifecycle } from "./workspace-lifecycle"
import { verifiedSandbox, workspaceOwner } from "./workspace-owner"
import { absent, directory, workspaceError } from "./workspace-paths"
import { sameSet, viewSnapshot } from "./workspace-snapshot"
import { readWorkspaceFile, type WorkspaceStore } from "./workspace-store"

export type AtomicCleanupResult =
  | { readonly kind: "cleaned"; readonly descriptor: AtomicWorkspaceDescriptor }
  | { readonly kind: "retained"; readonly workspaceId: string; readonly reason: string }

export type RunArtifactSweepResult = {
  readonly cleaned: readonly string[]
  readonly retained: readonly { readonly name: string; readonly reason: string }[]
}

const DEFAULT_STALE_RUN_MS = 24 * 60 * 60 * 1000
const DEFAULT_STALE_REMEDIATE_MS = 60 * 60 * 1000
const RUN_VIEW_NAME = /^omo-run-([a-zA-Z0-9_-]{1,128})$/
const REMEDIATE_VIEW_NAME = /^omo-remediate-[a-zA-Z0-9_-]{1,128}$/
const ACTIVE_CHILD_PHASES = new Set<AtomicWorkspaceDescriptor["phase"]>([
  "allocating",
  "created",
  "running",
  "stopped",
  "reviewing",
  "promoting",
  "indeterminate",
  "retained",
])
const SandboxMarkerSchema = z.object({ canonical: z.string(), view: z.string() })

export async function sweepWorkspace(
  context: {
    readonly client: AtomicClient
    readonly store: WorkspaceStore
    readonly ownerProbe: OwnerProbe
  },
  workspaceId: string,
  explicit: boolean,
): Promise<AtomicCleanupResult> {
  const { client, store, ownerProbe } = context
  const retain = (reason: string): AtomicCleanupResult => ({ kind: "retained", workspaceId, reason })
  try {
    const descriptor = await store.load(workspaceId)
    if (descriptor.pending_adoption !== undefined) return retain("adoption_not_finalized")
    if (descriptor.phase === "cleaned") return { kind: "cleaned", descriptor }
    if (descriptor.phase === "indeterminate" || descriptor.phase === "promoting" || descriptor.phase === "reviewing") {
      return retain("unresolved_promotion")
    }
    for (const id of await store.ids()) {
      if (id !== workspaceId && (await store.load(id)).phase === "promoting")
        return retain("interrupted_repository_insert")
    }
    const ownsStoppedChild =
      explicit &&
      descriptor.owner.host.pid === process.pid &&
      descriptor.owner.child === undefined &&
      descriptor.lifecycle_ended
    const owner = await workspaceOwner(descriptor, ownerProbe)
    if (owner !== "dead" && !(owner === "live" && ownsStoppedChild)) return retain(`owner_${owner}`)
    if (
      (await workspaceLifecycle(client, descriptor)) !== undefined ||
      (!descriptor.lifecycle_ended &&
        descriptor.phase !== "allocating" &&
        descriptor.phase !== "created" &&
        descriptor.phase !== "cleanup_pending")
    ) {
      return retain("lifecycle_not_ended")
    }
    const cwd = descriptor.repository_root
    const resume = descriptor.phase === "cleanup_pending"
    if (
      resume &&
      (descriptor.cleanup_proof === undefined || descriptor.cleanup_proof.target !== descriptor.target_view)
    ) {
      return retain("cleanup_proof_missing")
    }
    if (descriptor.lifecycle_run_id !== undefined && !descriptor.lifecycle_ended) return retain("lifecycle_not_ended")
    const treeExists = await directory(descriptor.sandbox_dir)
    if (!treeExists && !resume) return retain("verified_tree_missing")
    const listing = await client.viewList({ cwd })
    if (listing.repository_root !== cwd || listing.current_view === descriptor.view)
      return retain("view_ownership_unverified")
    const member = listing.views.find((item) => item.name === descriptor.view)
    if (member === undefined) {
      if (resume && !treeExists) {
        return { kind: "cleaned", descriptor: await store.save({ ...descriptor, phase: "cleaned" }) }
      }
      return retain("view_missing")
    }
    if (member.parent !== descriptor.source_view) return retain("view_ownership_unverified")
    const [source, target] = await Promise.all([
      viewSnapshot(client, cwd, descriptor.view, undefined, undefined, listing),
      viewSnapshot(client, cwd, descriptor.target_view, undefined, undefined, listing),
    ])
    if (source.state !== member.state || (resume && source.state !== descriptor.cleanup_proof?.state)) {
      return retain("view_changed")
    }
    if ((descriptor.integrated_generation ?? descriptor.promoted_generation) !== source.state) {
      if (source.state !== descriptor.base_state) return retain("unpromoted_changes")
    } else {
      const targetHashes = new Set(target.hashes)
      if (source.hashes.some((hash) => !targetHashes.has(hash))) return retain("unpromoted_changes")
    }
    let released = false
    if (treeExists) {
      if (resume) {
        const sandboxViews = await client.viewList({ cwd: descriptor.sandbox_dir })
        released = sandboxViews.current_view === descriptor.target_view
      }
      const verified = await verifiedSandbox(client, descriptor, released ? descriptor.target_view : descriptor.view)
      if (
        !verified.clean ||
        verified.entries.length !== 0 ||
        verified.state !== (released ? target.state : source.state)
      ) {
        return retain("unrecorded_changes")
      }
    }
    const pending = resume
      ? descriptor
      : await store.save({
          ...descriptor,
          phase: "cleanup_pending",
          operation_id: randomUUID(),
          cleanup_proof: { state: source.state, target: descriptor.target_view },
        })
    // Atomic 0.22.1 retains the working-copy registration after rm. Release its
    // selection only after proving and journaling that this sandbox is disposable.
    if (treeExists) {
      if (!released)
        await client[workspaceCommands].releaseSandboxView({ cwd: pending.sandbox_dir, view: pending.target_view })
      const current = await store.load(workspaceId)
      const ownerNow = await workspaceOwner(current, ownerProbe)
      if (ownerNow !== "dead" && !(ownerNow === "live" && ownsStoppedChild)) return retain(`owner_${ownerNow}`)
      if (current.operation_id !== pending.operation_id || (await workspaceLifecycle(client, current)) !== undefined) {
        return retain("cleanup_proof_changed")
      }
      const clean = await verifiedSandbox(client, current, current.target_view)
      const currentSource = await viewSnapshot(client, cwd, current.view)
      const currentTarget = await viewSnapshot(client, cwd, current.target_view)
      if (
        !clean.clean ||
        clean.entries.length !== 0 ||
        clean.state !== currentTarget.state ||
        currentSource.state !== source.state ||
        currentTarget.state !== target.state ||
        !sameSet(currentSource.hashes, source.hashes) ||
        !sameSet(currentTarget.hashes, target.hashes)
      ) {
        return retain("cleanup_proof_changed")
      }
      await rm(pending.sandbox_dir, { recursive: true })
    }
    await client[workspaceCommands].viewDelete({ cwd, view: pending.view })
    const after = await client.viewList({ cwd })
    if (after.repository_root !== cwd || after.views.some((view) => view.name === pending.view)) {
      throw workspaceError("cleanup_incomplete", "view delete", "Atomic did not confirm deletion of its owned view.")
    }
    return { kind: "cleaned", descriptor: await store.save({ ...pending, phase: "cleaned" }) }
  } catch (error) {
    if (error instanceof Error)
      return retain("code" in error && typeof error.code === "string" ? error.code : error.name)
    throw error
  }
}

export async function sweepRunArtifacts(
  context: {
    readonly client: AtomicClient
    readonly store: WorkspaceStore
  },
  options?: {
    readonly now?: () => number
    readonly staleRunMs?: number
    readonly staleRemediateMs?: number
  },
): Promise<RunArtifactSweepResult> {
  const { client, store } = context
  const now = options?.now ?? (() => Date.now())
  const staleRunMs = options?.staleRunMs ?? DEFAULT_STALE_RUN_MS
  const staleRemediateMs = options?.staleRemediateMs ?? DEFAULT_STALE_REMEDIATE_MS
  const cleaned: string[] = []
  const retained: { readonly name: string; readonly reason: string }[] = []

  const activeRunIds = new Set<string>()
  for (const id of await store.ids()) {
    let descriptor: AtomicWorkspaceDescriptor
    try {
      descriptor = await store.load(id)
    } catch (error) {
      if (error instanceof Error) return { cleaned, retained }
      throw error
    }
    if (descriptor.phase === "promoting") return { cleaned, retained }
    if (descriptor.run_id !== undefined && ACTIVE_CHILD_PHASES.has(descriptor.phase)) {
      activeRunIds.add(descriptor.run_id)
    }
  }

  const cwd = store.roots.repository
  const listing = await client.viewList({ cwd })
  if (listing.repository_root !== cwd) return { cleaned, retained }
  const viewsByName = new Map(listing.views.map((view) => [view.name, view]))
  const survivingViews = new Set(viewsByName.keys())

  let diskEntries: string[] = []
  try {
    diskEntries = await readdir(store.roots.sandboxes)
  } catch (error) {
    if (!absent(error)) throw error
  }
  const diskSet = new Set(diskEntries)
  const runNames = new Set<string>()
  const remediateNames = new Set<string>()
  for (const name of [...diskEntries, ...viewsByName.keys()]) {
    if (RUN_VIEW_NAME.test(name)) runNames.add(name)
    else if (REMEDIATE_VIEW_NAME.test(name)) remediateNames.add(name)
  }

  async function trySweepRemediate(name: string, deferIfParentPresent: boolean): Promise<boolean> {
    if (listing.current_view === name) {
      retained.push({ name, reason: "current_view" })
      return true
    }
    const member = viewsByName.get(name)
    if (member !== undefined && member.scope !== "draft") {
      retained.push({ name, reason: "view_ownership_unverified" })
      return true
    }
    const base = join(store.roots.sandboxes, name)
    let baseStat: Awaited<ReturnType<typeof lstat>> | undefined
    if (diskSet.has(name)) {
      try {
        baseStat = await lstat(base)
      } catch (error) {
        if (!absent(error)) throw error
      }
      if (baseStat !== undefined && (!baseStat.isDirectory() || baseStat.isSymbolicLink())) {
        retained.push({ name, reason: "unsafe_path" })
        return true
      }
    }
    const parentIsRun = typeof member?.parent === "string" && RUN_VIEW_NAME.test(member.parent)
    const parentGone = parentIsRun && typeof member?.parent === "string" && !survivingViews.has(member.parent)
    const stale = baseStat === undefined || now() - Number(baseStat.mtimeMs) >= staleRemediateMs
    if (!parentGone && !stale) {
      if (deferIfParentPresent && parentIsRun) return false
      retained.push({ name, reason: "recent_remediation_fork" })
      return true
    }
    try {
      if (baseStat !== undefined) {
        const tree = join(base, "tree")
        if (await directory(tree)) {
          let markerMatches = false
          try {
            const marker = SandboxMarkerSchema.safeParse(
              JSON.parse(await readWorkspaceFile(join(tree, ".atomic-sandbox"))),
            )
            markerMatches = marker.success && marker.data.canonical === cwd && marker.data.view === name
          } catch (error) {
            if (!absent(error)) throw error
          }
          if (markerMatches && member !== undefined) {
            await client[workspaceCommands].discardSandboxView({ cwd: tree, view: listing.current_view })
          }
        }
        await rm(base, { recursive: true, force: true })
      }
      if (member !== undefined) {
        await client[workspaceCommands].viewDelete({ cwd, view: name })
        survivingViews.delete(name)
      }
      cleaned.push(name)
    } catch (error) {
      if (error instanceof Error) {
        retained.push({ name, reason: "code" in error && typeof error.code === "string" ? error.code : error.name })
      } else {
        throw error
      }
    }
    return true
  }

  const deferredRemediate: string[] = []
  for (const name of remediateNames) {
    if (!(await trySweepRemediate(name, true))) deferredRemediate.push(name)
  }

  for (const name of runNames) {
    const match = RUN_VIEW_NAME.exec(name)
    const id = match?.[1]
    if (id === undefined) continue
    if (activeRunIds.has(id)) {
      retained.push({ name, reason: "active_children" })
      continue
    }
    if (listing.current_view === name) {
      retained.push({ name, reason: "current_view" })
      continue
    }
    const member = viewsByName.get(name)
    const base = join(store.roots.sandboxes, name)
    let baseStat: Awaited<ReturnType<typeof lstat>> | undefined
    if (diskSet.has(name)) {
      try {
        baseStat = await lstat(base)
      } catch (error) {
        if (!absent(error)) throw error
      }
      if (baseStat !== undefined && (!baseStat.isDirectory() || baseStat.isSymbolicLink())) {
        retained.push({ name, reason: "unsafe_path" })
        continue
      }
    }
    try {
      if (baseStat !== undefined) {
        const runFile = join(base, "run.json")
        const fileStat = await lstat(runFile)
        if (!fileStat.isFile() || fileStat.isSymbolicLink()) {
          retained.push({ name, reason: "invalid_run_record" })
          continue
        }
        const parsed = RunRecordSchema.safeParse(JSON.parse(await readWorkspaceFile(runFile)))
        if (!parsed.success || parsed.data.id !== id) {
          retained.push({ name, reason: "invalid_run_record" })
          continue
        }
        const run = parsed.data
        if (member !== undefined && (member.scope !== "draft" || member.parent !== run.lead)) {
          retained.push({ name, reason: "view_ownership_unverified" })
          continue
        }
        const lead = await viewSnapshot(client, cwd, run.lead)
        const leadHashes = new Set(lead.hashes)
        if (run.hashes.some((hash) => !leadHashes.has(hash))) {
          retained.push({ name, reason: "unpromoted_changes" })
          continue
        }
        if (member !== undefined) {
          const actual = await viewSnapshot(client, cwd, name)
          if (actual.hashes.some((hash) => !leadHashes.has(hash))) {
            retained.push({ name, reason: "unpromoted_changes" })
            continue
          }
        }
        const stale = now() - fileStat.mtimeMs >= staleRunMs
        if (!run.completed && !stale) {
          retained.push({ name, reason: "active_run" })
          continue
        }
        const tree = join(base, "tree")
        if (await directory(tree)) {
          const marker = SandboxMarkerSchema.safeParse(
            JSON.parse(await readWorkspaceFile(join(tree, ".atomic-sandbox"))),
          )
          if (!marker.success || marker.data.canonical !== cwd || marker.data.view !== name) {
            retained.push({ name, reason: "view_ownership_unverified" })
            continue
          }
          const status = await client.status({ cwd: tree })
          if (status.repository_root !== tree || status.view !== name || !status.clean || status.entries.length !== 0) {
            retained.push({ name, reason: "unrecorded_changes" })
            continue
          }
          await client[workspaceCommands].releaseSandboxView({ cwd: tree, view: run.lead })
        }
        await rm(base, { recursive: true, force: true })
        if (member !== undefined) {
          await client[workspaceCommands].viewDelete({ cwd, view: name })
          survivingViews.delete(name)
        }
        cleaned.push(name)
      } else if (member !== undefined) {
        if (member.scope !== "draft" || typeof member.parent !== "string") {
          retained.push({ name, reason: "view_ownership_unverified" })
          continue
        }
        const parent = await viewSnapshot(client, cwd, member.parent)
        const parentHashes = new Set(parent.hashes)
        const actual = await viewSnapshot(client, cwd, name)
        if (actual.hashes.some((hash) => !parentHashes.has(hash))) {
          retained.push({ name, reason: "unpromoted_changes" })
          continue
        }
        await client[workspaceCommands].viewDelete({ cwd, view: name })
        survivingViews.delete(name)
        cleaned.push(name)
      }
    } catch (error) {
      if (error instanceof Error) {
        retained.push({ name, reason: "code" in error && typeof error.code === "string" ? error.code : error.name })
      } else {
        throw error
      }
    }
  }

  for (const name of deferredRemediate) {
    await trySweepRemediate(name, false)
  }

  return { cleaned, retained }
}
