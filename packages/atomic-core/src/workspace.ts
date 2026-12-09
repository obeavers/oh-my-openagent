import type { IsolationOwner, OwnerProbe } from "@oh-my-opencode/isolation-core/owner"
import { processOwnerProbe } from "@oh-my-opencode/isolation-core/process-identity"
import type { OmoAtomicSettings } from "@oh-my-opencode/omo-config-core"
import { createAtomicRecordingGuard } from "./recording-guard"
import { integrateRunChild } from "./run-integration"
import { createRunView, loadRunView, verifyPredecessors, type RunBinding } from "./run-view"
import { type AtomicPromotionAuditOptions, promoteWorkspace } from "./promotion"
import { finishRunViewDetailed, type RunCompletion } from "./run-promotion"
import type { AtomicReadyProbe } from "./probe"
import { adoptWorkspace, type AtomicWorkspaceAdoption } from "./workspace-adoption"
import { allocateWorkspace, type AtomicWorkspaceRequest } from "./workspace-allocation"
import { type LeaseTimerHandle, workspaceLeases } from "./workspace-leases"
import { endWorkspaceLifecycle, workspaceLifecycle } from "./workspace-lifecycle"
import { createWorkspaceCompletion } from "./workspace-completion"
import { markWorkspace, verifiedSandbox, workspaceOwner } from "./workspace-owner"
import { workspaceError } from "./workspace-paths"
import { prepareSandboxHandoff } from "./workspace-sandbox-handoff"
import { sameSet, stoppedSourceProjection } from "./workspace-snapshot"
import { sweepRunArtifacts, sweepWorkspace } from "./workspace-sweep"

export type AtomicWorkspaceOptions = {
  readonly integrateRunChild?: (id: string) => Promise<import("./workspace-descriptor").AtomicWorkspaceDescriptor>
  readonly authorization: AtomicReadyProbe
  readonly home: string
  readonly sandboxRoot?: string
  readonly timeoutMs?: number
  readonly recorderHealthy: (scope: {
    readonly sessionId: string
    readonly cwd: string
    readonly workspaceId?: string
  }) => boolean | Promise<boolean>
  readonly invalidateContext: (repository: string) => void
  readonly warn: (message: string) => void
  readonly flushParent?: (sessionId: string) => Promise<boolean>
  readonly settleParent?: (scope: { cwd: string; sessionId: string; untracked: readonly string[] }) => Promise<boolean>
  readonly ownerProbe?: OwnerProbe
  readonly isolation?: OmoAtomicSettings["isolation"]
  readonly setTimer?: (callback: () => void, ms: number) => LeaseTimerHandle
  readonly clearTimer?: (handle: LeaseTimerHandle) => void
}

export async function createAtomicWorkspaceService(options: AtomicWorkspaceOptions) {
  const { authorization, home } = options
  const { client, identity, capabilities, repositoryRoot: repository } = authorization
  if (!capabilities.mutations)
    throw workspaceError("unsupported_platform", "workspace", "Atomic workspace mutations are unavailable.")
  if (identity !== "present")
    throw workspaceError("identity_missing", "workspace", "Atomic workspace requires a configured identity.")
  const { store, acquire, verifyNoInterruptedInsert, recordingLock } = await createAtomicRecordingGuard({
    client,
    home,
    repository,
    sandboxRoot: options.sandboxRoot,
  })
  const ownerProbe = options.ownerProbe ?? processOwnerProbe
  const pending = new Set<Promise<unknown>>()
  const active = new Set<string>()
  let closing = false
  let warnedCopy = false

  const track = <T>(operation: () => Promise<T>) => {
    const promise = operation()
    pending.add(promise)
    return promise.finally(() => pending.delete(promise))
  }
  const admission = () => {
    if (closing) throw workspaceError("cancelled", "workspace", "Workspace admission has shut down.")
  }
  const healthy = async (scope: Parameters<AtomicWorkspaceOptions["recorderHealthy"]>[0]) => {
    if (!(await options.recorderHealthy(scope))) {
      throw workspaceError("recording_owner_conflict", "workspace", "The selected Atomic recorder is not healthy.")
    }
  }
  async function locked<T>(operation: () => Promise<T>): Promise<T> {
    const release = await acquire({ timeoutMs: options.timeoutMs ?? 5000 })
    try {
      return await operation()
    } finally {
      release()
    }
  }

  const settlingParents = new Map<string, Promise<void>>()
  function settleParent(cwd: string, sessionId: string) {
    const key = JSON.stringify([cwd, sessionId])
    const pending = settlingParents.get(key)
    if (pending) return pending
    const settle = settleParentOnce(cwd, sessionId).finally(() => settlingParents.delete(key))
    settlingParents.set(key, settle)
    return settle
  }
  async function settleParentOnce(cwd: string, sessionId: string) {
    if (!options.settleParent) return
    if (options.flushParent && !(await options.flushParent(sessionId)))
      throw workspaceError(
        "recording_owner_conflict",
        "parent settle",
        "Parent recorder could not flush before admission.",
      )
    const source = await client.status({ cwd })
    if (source.repository_root !== repository)
      throw workspaceError("ownership_mismatch", "parent settle", "Not the canonical checkout.")
    if (!source.clean || source.entries.length) {
      await healthy({ cwd, sessionId })
      if (
        !(await options.settleParent({
          cwd,
          sessionId,
          untracked: source.entries.filter((entry) => entry.code === "?").map((entry) => entry.path),
        }))
      )
        throw workspaceError(
          "recording_owner_conflict",
          "parent settle",
          "No active parent recording turn could be settled.",
        )
    }
  }

  const leases = workspaceLeases({
    client,
    store,
    warn: options.warn,
    run: (operation) => track(() => locked(operation)),
    setTimer: options.setTimer,
    clearTimer: options.clearTimer,
  })

  async function stop(id: string, settle: () => Promise<void>, childSessionId?: string | null) {
    // Adapters attest their child is stopped and have drained the recorder before this returns.
    try {
      await settle()
      return await locked(async () => {
        const current = await store.load(id)
        if (current.pending_adoption !== undefined) {
          throw workspaceError("operation_indeterminate", "stop", "Recover the interrupted workspace adoption first.")
        }
        if (current.phase === "indeterminate")
          throw workspaceError("operation_indeterminate", "stop", "Reconcile the retained workspace receipt first.")
        if (current.lifecycle_ended) return current
        if (!["allocating", "created", "running", "retained"].includes(current.phase)) {
          throw workspaceError("invalid_input", "stop", "Workspace cannot be stopped from its current phase.")
        }
        const owner = await workspaceOwner(current, ownerProbe)
        if (owner !== "dead" && !(owner === "live" && current.owner.host.pid === process.pid)) {
          throw workspaceError("ownership_mismatch", "stop", "Workspace lifecycle belongs to another host.")
        }
        const before = await verifiedSandbox(client, current)
        const stoppedSource = await stoppedSourceProjection(client, current, before)
        const lifecycleReceipt = await endWorkspaceLifecycle(client, current)
        if (childSessionId !== undefined) {
          const receipt = lifecycleReceipt?.sessions.length === 1 ? lifecycleReceipt.sessions[0] : undefined
          const status = await verifiedSandbox(client, current)
          if (
            !receipt ||
            (childSessionId !== null && receipt.session_id !== childSessionId) ||
            receipt.view !== current.view ||
            receipt.agent_name !== current.executor ||
            !stoppedSource ||
            status.state !== stoppedSource.state ||
            !status.clean ||
            status.entries.length ||
            !sameSet(lifecycleReceipt?.views ?? [], [current.view]) ||
            !sameSet(lifecycleReceipt?.change_hashes ?? [], receipt.change_hashes) ||
            !receipt.change_hashes.every((hash) => stoppedSource.hashes.includes(hash))
          ) {
            await store.save({
              ...current,
              phase: "indeterminate",
              lifecycle_ended: true,
              lifecycle_receipt: lifecycleReceipt,
              retained_reason: "child_receipt_mismatch",
            })
            throw workspaceError(
              "operation_indeterminate",
              "child receipt",
              "Child status and lifecycle receipt do not identify the same settled recording.",
              true,
            )
          }
        }
        if ((await workspaceLifecycle(client, current)) !== undefined) {
          throw workspaceError(
            "operation_indeterminate",
            "stop",
            "The lifecycle remains active after the end receipt.",
            true,
          )
        }
        const stopped = {
          ...current,
          phase: "stopped",
          lifecycle_ended: true,
          lifecycle_receipt: lifecycleReceipt,
          owner: { host: current.owner.host },
          stopped_source: stoppedSource,
        } as const
        const marker = current.owner.child === undefined ? current.owner_marker_hash : await markWorkspace(stopped)
        return store.save({ ...stopped, owner_marker_hash: marker })
      })
    } finally {
      leases.cancel(id)
      active.delete(id)
    }
  }

  const promote = (id: string, audit?: AtomicPromotionAuditOptions) => {
    admission()
    return track(() =>
      locked(async () => {
        const item = await store.load(id)
        if (item.phase === "promoted") return { kind: "promoted", descriptor: item } as const
        await healthy({ sessionId: item.session_id, cwd: item.sandbox_dir, workspaceId: id })
        if (!item.lifecycle_ended || (item.phase !== "stopped" && item.phase !== "reviewing")) {
          throw workspaceError(
            "invalid_input",
            "promotion",
            "Only a settled workspace can be promoted; reconcile uncertain insertion manually.",
          )
        }
        const liveness = await workspaceOwner(item, ownerProbe)
        if (
          liveness !== "dead" &&
          !(liveness === "live" && item.owner.host.pid === process.pid && item.owner.child === undefined)
        ) {
          throw workspaceError("ownership_mismatch", "promotion", "Workspace ownership or liveness is not verified.")
        }
        if ((await workspaceLifecycle(client, item)) !== undefined) {
          throw workspaceError("invalid_input", "promotion", "Workspace lifecycle must be ended before promotion.")
        }
        await verifyNoInterruptedInsert()
        return promoteWorkspace(
          { client, store, invalidate: options.invalidateContext, audit: audit ?? options.isolation?.audit },
          item,
        )
      }),
    )
  }

  return {
    load: store.load,
    completion: createWorkspaceCompletion(store, locked),
    acquireRecordingLock: recordingLock,
    createRun(request: RunBinding) {
      admission()
      return track(async () => {
        await settleParent(request.cwd, request.sessionId)
        return locked(async () => {
          await healthy({ cwd: request.cwd, sessionId: request.sessionId })
          await verifyNoInterruptedInsert()
          return createRunView(client, store, request)
        })
      })
    },
    finishRunDetailed(request: RunCompletion) {
      admission()
      return track(() =>
        locked(async () => {
          await verifyNoInterruptedInsert()
          const result = await finishRunViewDetailed(client, store, {
            ...request,
            audit: request.audit ?? options.isolation?.audit,
          })
          if (result.status === "promoted") options.invalidateContext(repository)
          if (result.status === "review_required" && result.violations !== undefined) {
            options.warn(
              `Atomic run ${request.runId} blocked by ${result.violations.length} publication validation violation(s).`,
            )
          }
          if (
            result.status === "review_required" &&
            result.reason === "audit_blocked" &&
            result.auditSummary !== undefined
          ) {
            options.warn(
              `Atomic run ${request.runId} blocked by ${result.auditSummary.blockingFindings.length} review audit finding(s) at or above ${result.auditSummary.blockOn}.`,
            )
          }
          return result
        }),
      )
    },
    finishRun(request: RunCompletion) {
      admission()
      return track(() =>
        locked(async () => {
          await verifyNoInterruptedInsert()
          const result = await finishRunViewDetailed(client, store, {
            ...request,
            audit: request.audit ?? options.isolation?.audit,
          })
          if (result.status === "promoted") options.invalidateContext(repository)
          if (result.status === "review_required" && result.violations !== undefined) {
            options.warn(
              `Atomic run ${request.runId} blocked by ${result.violations.length} publication validation violation(s).`,
            )
          }
          if (
            result.status === "review_required" &&
            result.reason === "audit_blocked" &&
            result.auditSummary !== undefined
          ) {
            options.warn(
              `Atomic run ${request.runId} blocked by ${result.auditSummary.blockingFindings.length} review audit finding(s) at or above ${result.auditSummary.blockOn}.`,
            )
          }
          return result.status
        }),
      )
    },
    integrate(id: string) {
      admission()
      const enqueue = options.integrateRunChild
      if (enqueue) return track(() => enqueue(id))
      return track(() =>
        locked(async () => {
          await verifyNoInterruptedInsert()
          const child = await store.load(id)
          if (child.phase === "integrated" && child.run_id) {
            const target = await loadRunView(client, store, child.run_id)
            await verifyPredecessors(store, target.run, [id])
            return child
          }
          const descriptor = await integrateRunChild(client, store, child)
          options.invalidateContext(repository)
          return descriptor
        }),
      )
    },
    prepare(request: AtomicWorkspaceRequest) {
      admission()
      return track(async () => {
        await settleParent(request.cwd, request.recorderSessionId ?? request.sessionId)
        return locked(async () => {
          await healthy({ cwd: request.cwd, sessionId: request.recorderSessionId ?? request.sessionId })
          await verifyNoInterruptedInsert()
          const handoff = await prepareSandboxHandoff(client, options.isolation, request.handoff)
          const result = await allocateWorkspace(
            {
              client,
              store,
              warn(message) {
                if (!warnedCopy) options.warn(message)
                warnedCopy = true
              },
            },
            request,
          )
          let artifact: Awaited<ReturnType<NonNullable<typeof handoff>>> | undefined
          try {
            artifact = await handoff?.(result.descriptor)
          } catch (error) {
            const id = result.descriptor.workspace_id
            leases.cancel(id)
            active.delete(id)
            try {
              const current = await store.load(id)
              if (!current.lifecycle_ended) {
                const lifecycleReceipt = await endWorkspaceLifecycle(client, current)
                await store.save({
                  ...current,
                  phase: "stopped",
                  lifecycle_ended: true,
                  lifecycle_receipt: lifecycleReceipt,
                  owner: { host: current.owner.host },
                })
              }
              await sweepWorkspace({ client, store, ownerProbe }, id, true)
            } catch (cleanupError) {
              options.warn(
                `Atomic workspace ${id} rollback after handoff failure incomplete: ${
                  cleanupError instanceof Error ? cleanupError.message : String(cleanupError)
                }`,
              )
            }
            throw error
          }
          active.add(result.descriptor.workspace_id)
          leases.schedule(result.descriptor.workspace_id, request.leaseSeconds)
          return artifact === undefined ? result : { ...result, handoff: artifact }
        })
      })
    },
    adopt(id: string, request: AtomicWorkspaceAdoption) {
      admission()
      return track(() =>
        locked(async () => {
          const result = await adoptWorkspace(
            {
              client,
              store,
              ownerProbe,
              admitWriter: async () => {
                await healthy({ sessionId: request.sessionId, cwd: repository, workspaceId: id })
                await verifyNoInterruptedInsert()
              },
            },
            id,
            request,
          )
          if (result.kind === "resumed") {
            active.add(id)
            leases.schedule(id, result.descriptor.lease_seconds)
          }
          return result
        }),
      )
    },
    setChild(id: string, child: NonNullable<IsolationOwner["child"]>) {
      admission()
      return track(() =>
        locked(async () => {
          const previous = await store.load(id)
          if (
            previous.pending_adoption !== undefined ||
            previous.phase !== "running" ||
            previous.owner.host.pid !== process.pid
          ) {
            throw workspaceError("ownership_mismatch", "child owner", "Only the active owner can attach a child.")
          }
          const descriptor = { ...previous, owner: { ...previous.owner, child } }
          return store.save({ ...descriptor, owner_marker_hash: await markWorkspace(descriptor) })
        }),
      )
    },
    stop(id: string, settle: () => Promise<void>, childSessionId?: string | null) {
      admission()
      return track(() => stop(id, settle, childSessionId))
    },
    promote,
    cleanup: (id: string) => track(() => locked(() => sweepWorkspace({ client, store, ownerProbe }, id, true))),
    sweep: (sweepOptions?: { readonly staleRunMs?: number; readonly staleRemediateMs?: number }) =>
      track(() =>
        locked(async () => {
          const result = []
          for (const id of await store.ids())
            result.push(await sweepWorkspace({ client, store, ownerProbe }, id, false))
          await sweepRunArtifacts({ client, store }, sweepOptions)
          return result
        }),
      ),
    dispose(): void {
      closing = true
      leases.dispose()
    },
    async shutdown(settle: (id: string) => Promise<void>) {
      closing = true
      leases.dispose()
      await Promise.allSettled(pending)
      return Promise.allSettled([...active].map((id) => stop(id, () => settle(id))))
    },
  }
}

export type AtomicWorkspaceService = Awaited<ReturnType<typeof createAtomicWorkspaceService>>
