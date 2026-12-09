import {
  AtomicError,
  configuredSandboxHandoff,
  type AtomicAuditSummary,
  type AtomicWorkspaceDescriptor,
  type AtomicWorkspaceService,
} from "@oh-my-opencode/atomic-core"
import { processOwnerProbe } from "@oh-my-opencode/isolation-core/process-identity"
import type { ExtensionFactory } from "@code-yeongyu/senpi"
import type { OmoAtomicSettings } from "@oh-my-opencode/omo-config-core"
import { log } from "@oh-my-opencode/utils"
import type { ManagedChildHandle } from "../manager/child-handle"
import { CURATED_READONLY_AGENT_NAMES } from "../agents/builtin"
import { createIsolationWiring, type IsolationWiringPorts } from "../manager/isolation-wiring"
import type { ManagerStartSpec } from "../manager/types"
import { isSpawnSpecV1, type TaskRecord } from "../state"
import type { AtomicTaskWorkspace } from "./workspace-spec"
import { atomicAllocationOwner } from "./workspace-lifecycle-owner"

export async function verifyStoppedMemberRecording(atomic: AtomicTaskWorkspacePort, record: TaskRecord): Promise<void> {
  const id = record.workspace?.descriptor.workspace_id
  if (id === undefined || atomic.verifyMemberRecording === undefined) {
    throw new Error("Atomic member settlement requires a recording receipt verifier.")
  }
  const current = await atomic.service.load(id)
  if (current.lifecycle_ended) return
  const child = current.owner.child
  if (child === undefined) throw new Error("Atomic workspace member has no stamped child owner.")
  if (child.kind === "process" && (await processOwnerProbe.pidAlive(child.pid, null)) !== "dead") {
    throw new Error("Atomic workspace member process has not been confirmed stopped.")
  }
  await atomic.verifyMemberRecording(current, record.child_session_id, async (recorderPid) => {
    if (
      child.kind === "process" &&
      recorderPid !== child.pid &&
      (await processOwnerProbe.pidAlive(recorderPid, null)) !== "dead"
    ) {
      throw new Error("Atomic workspace member recorder process has not been confirmed stopped.")
    }
  })
}

export type AtomicTaskWorkspacePort = {
  readonly service: AtomicWorkspaceService
  readonly settings: OmoAtomicSettings["isolation"]
  readonly resolveSource: (cwd: string, sessionId: string) => Promise<{ readonly cwd: string; readonly intent: string }>
  readonly recorder: (descriptor: AtomicWorkspaceDescriptor) => ExtensionFactory
  readonly correlate?: (parentSessionId: string) => ExtensionFactory
  readonly verifyMemberRecording?: (
    descriptor: AtomicWorkspaceDescriptor,
    childSessionId: string | undefined,
    verifyRecorderStopped: (pid: number) => Promise<void>,
  ) => Promise<unknown>
  readonly cleanupRunView?: (runId: string) => Promise<void>
  readonly hasRunView?: (runId: string) => Promise<boolean>
}

type WorkspacePorts = IsolationWiringPorts & {
  readonly atomic?: AtomicTaskWorkspacePort
}

export function createTaskWorkspaceRuntime(ports: WorkspacePorts) {
  const legacy = createIsolationWiring(ports)
  const atomic = ports.atomic
  const stamps = new Map<string, Promise<void>>()
  let warnedLegacyMerge = false

  function save(recordId: string, descriptor: AtomicWorkspaceDescriptor, auditSummary?: AtomicAuditSummary): void {
    ports.store.mutate(recordId, (record) =>
      record.workspace?.descriptor.workspace_id === descriptor.workspace_id
        ? {
            ...record,
            workspace: {
              ...record.workspace,
              descriptor,
              ...(auditSummary === undefined ? {} : { audit_summary: auditSummary }),
            },
          }
        : record,
    )
  }

  function shouldUseAtomic(spec: ManagerStartSpec) {
    if (atomic?.settings.enabled !== true) return false
    if (spec.team_role === "member") return atomic.settings.teams && spec.atomicTeamWorkspace === true
    if (spec.atomicRunId === undefined && spec.subagent_type && CURATED_READONLY_AGENT_NAMES.has(spec.subagent_type)) {
      return false
    }
    return (
      atomic.settings.tasks &&
      (spec.atomicRunId !== undefined || (spec.isolated ?? (atomic.settings.subagents || legacy.isolates(spec))))
    )
  }

  return {
    isolates(spec: ManagerStartSpec) {
      if (atomic?.settings.enabled && spec.team_role !== "member" && spec.atomicRunId === undefined) {
        if (spec.subagent_type && CURATED_READONLY_AGENT_NAMES.has(spec.subagent_type)) return false
        if (spec.isolated === false && atomic.settings.tasks && atomic.settings.subagents)
          log("Atomic task isolation explicitly disabled; attribution in the shared checkout is approximate.", {
            parentSessionId: spec.parent_session_id,
          })
      }
      return shouldUseAtomic(spec) || legacy.isolates(spec)
    },
    async prepare(spec: ManagerStartSpec, taskId: string) {
      if (spec.atomicRunId && (!atomic || !shouldUseAtomic(spec)))
        return { ok: false as const, reason: "Atomic run workspace is unavailable." }
      if (atomic === undefined || !shouldUseAtomic(spec)) {
        const prepared = await legacy.prepare(spec, taskId)
        return prepared.ok ? { ...prepared, provider: "legacy" as const, cwd: prepared.handle.mergedDir } : prepared
      }
      const cwd = spec.cwd ?? ports.cwd
      try {
        if (
          !warnedLegacyMerge &&
          spec.team_role !== "member" &&
          (spec.merge !== undefined ||
            ports.config.isolation.merge !== "patch" ||
            ports.config.isolation.commits !== "generic")
        ) {
          warnedLegacyMerge = true
          log("Atomic workspaces ignore legacy task isolation merge and commits settings")
        }
        let source: { readonly cwd: string; readonly intent: string }
        try {
          source = await atomic.resolveSource(cwd, spec.parent_session_id)
        } catch (error) {
          if (
            error instanceof Error &&
            (error instanceof AtomicError || error.name === "AtomicError") &&
            "code" in error &&
            error.code === "invalid_input"
          ) {
            const detail = error.message.trim()
            const defaultGuidance =
              "Run atomic_intent author and atomic_intent start before launching an isolated task, or explicitly pass isolated: false to run in the shared checkout."
            const reason =
              detail.length > 0
                ? spec.team_role !== "member" &&
                  spec.atomicRunId === undefined &&
                  spec.isolated === undefined &&
                  !detail.includes("isolated: false")
                  ? `${detail} Pass isolated: false to run in the shared checkout.`
                  : detail
                : defaultGuidance
            return { ok: false as const, reason }
          }
          throw error
        }
        const { cwd: childCwd, descriptor } = await atomic.service.prepare({
          cwd: source.cwd,
          sessionId: atomicAllocationOwner(spec.parent_session_id),
          recorderSessionId: spec.parent_session_id,
          predecessorWorkspaces: spec.predecessorWorkspaces,
          runId: spec.atomicRunId ?? (spec.atomicTeamWorkspace ? spec.team_run_id : undefined),
          executor: "pi",
          workItem: source.intent,
          leaseSeconds: atomic.settings.lease_seconds,
          handoff: configuredSandboxHandoff(atomic.settings),
        })
        const workspace: AtomicTaskWorkspace = {
          provider: "atomic",
          descriptor,
          apply: spec.apply ?? ports.config.isolation.apply,
          promotion: spec.team_role === "member" ? "manual" : atomic.settings.promotion,
        }
        return { ok: true as const, provider: "atomic" as const, cwd: childCwd, workspace }
      } catch (error) {
        if (!(error instanceof Error)) throw error
        return { ok: false as const, reason: error.message }
      }
    },
    bind: legacy.bind,
    async discard(taskId: string, workspace?: AtomicTaskWorkspace) {
      if (workspace === undefined) return legacy.discard(taskId)
      if (atomic === undefined) return
      const id = workspace.descriptor.workspace_id
      await atomic.service.stop(id, async () => undefined)
      await atomic.service.cleanup(id)
    },
    stamp(taskId: string, handle: ManagedChildHandle) {
      const workspace = ports.store.load(taskId)?.workspace
      if (workspace === undefined) return legacy.stamp(taskId, handle)
      if (atomic === undefined) return Promise.resolve()
      const child =
        handle.hostSession !== undefined
          ? {
              kind: "host-session" as const,
              socket: handle.hostSession.socket,
              session_path: handle.hostSession.sessionPath,
            }
          : handle.pid === undefined
            ? undefined
            : { kind: "process" as const, pid: handle.pid }
      if (child === undefined) return Promise.resolve()
      const operation = atomic.service
        .setChild(workspace.descriptor.workspace_id, child)
        .then(
          (descriptor) => save(taskId, descriptor),
          (error: unknown) => log("Atomic task child owner stamp failed", { taskId, error: String(error) }),
        )
        .finally(() => {
          if (stamps.get(taskId) === operation) stamps.delete(taskId)
        })
      stamps.set(taskId, operation)
      return operation
    },
    async settle(taskId: string, success: boolean, stopChild: () => Promise<void>, teamEnding = false) {
      const record = ports.store.load(taskId)
      const workspace = record?.workspace
      if (workspace === undefined) return legacy.settle(taskId, success)
      if (atomic === undefined || (record?.team_role === "member" && !teamEnding)) return
      const id = workspace.descriptor.workspace_id
      await stamps.get(taskId)
      const descriptor = await atomic.service.stop(
        id,
        async () => {
          await stopChild()
          if (record?.team_role === "member") await verifyStoppedMemberRecording(atomic, record)
        },
        success && record?.team_role !== "member" ? (record?.child_session_id ?? null) : undefined,
      )
      save(taskId, descriptor)
      if (success && descriptor.run_id) {
        save(taskId, await atomic.service.integrate(id))
      } else if (success && workspace.apply && workspace.promotion === "on_success") {
        const promotion = await atomic.service.promote(id)
        const auditSummary =
          promotion.kind === "promoted" || promotion.kind === "audit_blocked" ? promotion.auditSummary : undefined
        save(taskId, promotion.descriptor, auditSummary)
        if (promotion.kind === "audit_blocked") {
          log("Atomic workspace promotion blocked by review audit", {
            taskId,
            workspaceId: id,
            riskRating: promotion.auditSummary.riskRating,
            blockOn: promotion.auditSummary.blockOn,
            blockingFindings: promotion.auditSummary.blockingFindings.length,
          })
        } else if (promotion.kind === "promoted") {
          try {
            await atomic.service.cleanup(id)
          } catch (error) {
            log("Atomic post-promote workspace cleanup failed", {
              taskId,
              workspaceId: id,
              error: error instanceof Error ? error.message : String(error),
            })
          }
        }
      }
    },
    async recoverCompletion(record: TaskRecord): Promise<TaskRecord> {
      const workspace = record.workspace
      if (
        !atomic ||
        !workspace ||
        !record.owner ||
        !workspace.descriptor.run_id ||
        record.owner.runId !== workspace.descriptor.run_id ||
        !record.final_response ||
        workspace.settling_epoch !== record.notification.run_epoch ||
        record.cancel_requested ||
        !(
          ["running", "lost", "interrupted"].includes(record.status) ||
          (record.status === "error" && record.failure_kind === "suspended_unresumable")
        )
      )
        return record
      const id = workspace.descriptor.workspace_id
      const current = await atomic.service.load(id)
      if (!["integrated", "promoting", "stopped"].includes(current.phase)) return record
      const descriptor = await atomic.service.integrate(id)
      if (descriptor.phase !== "integrated") return record
      return (
        ports.store.mutate(record.task_id, (fresh) =>
          fresh.workspace?.descriptor.workspace_id === id &&
          fresh.notification.run_epoch === workspace.settling_epoch &&
          fresh.status === record.status &&
          !fresh.cancel_requested
            ? {
                ...fresh,
                status: "completed",
                workspace: { ...fresh.workspace, descriptor },
                terminal_at: fresh.terminal_at ?? new Date().toISOString(),
              }
            : fresh,
        ) ?? record
      )
    },
    async recover(record: TaskRecord): Promise<TaskRecord | undefined> {
      const workspace = record.workspace
      if (workspace === undefined) return record
      if (atomic === undefined || record.spawn_spec === undefined || !isSpawnSpecV1(record.spawn_spec)) return undefined
      if (workspace.settling_epoch === record.notification.run_epoch && record.final_response) return undefined
      const { descriptor } = workspace
      const sessionId =
        descriptor.session_id === record.parent_session_id
          ? atomicAllocationOwner(record.parent_session_id, descriptor.workspace_id.slice("atomic-".length))
          : descriptor.session_id
      const result = await atomic.service.adopt(descriptor.workspace_id, {
        owner: { host: { pid: ports.hostPid } },
        sessionId,
        executor: descriptor.executor,
      })
      save(record.task_id, result.descriptor)
      if (result.kind === "settle_only") return undefined
      return {
        ...record,
        workspace: { ...workspace, descriptor: result.descriptor },
        spawn_spec: {
          ...record.spawn_spec,
          cwd: result.cwd,
        },
      }
    },
  }
}
