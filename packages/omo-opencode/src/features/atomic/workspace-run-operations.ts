import { randomUUID } from "node:crypto"
import { join } from "node:path"
import { AtomicError, configuredSandboxHandoff } from "@oh-my-opencode/atomic-core"
import type { ToolContext } from "@opencode-ai/plugin"
import { withLock } from "@oh-my-opencode/team-core/team-state-store/locks"
import type { TeamModeConfig } from "../../config/schema/team-mode"
import { leadOwnsWorkspace, type TeamAtomicWorkspaces } from "../team-mode/team-runtime/atomic-member-workspace"
import { getRuntimeStateDir, resolveBaseDir } from "../team-mode/team-registry/paths"
import { listActiveTeams, loadRuntimeState } from "../team-mode/team-state-store/store"
import type { ActiveAtomicRuntime } from "./runtime"

export const workspaceIdPattern = /^atomic-[0-9a-f]{32}$/
export const runIdPattern = /^[a-zA-Z0-9_-]{1,128}$/

type WorkspaceService = Awaited<ReturnType<TeamAtomicWorkspaces["service"]>>
type WorkspaceScope = Awaited<ReturnType<ActiveAtomicRuntime["scope"]>>

export async function runWithTeamLock<T>(
  config: TeamModeConfig | undefined,
  sessionID: string,
  match: { readonly workspaceId?: string; readonly runId?: string },
  apply: () => Promise<T>,
): Promise<T> {
  if (config?.enabled !== true) return apply()
  for (const team of await listActiveTeams(config)) {
    if (team.leadSessionId !== sessionID) continue
    if (match.runId !== undefined) {
      if (team.teamRunId !== match.runId) continue
    } else if (match.workspaceId !== undefined) {
      const state = await loadRuntimeState(team.teamRunId, config)
      if (!state.members.some((member) => member.atomic_workspace?.workspace_id === match.workspaceId)) continue
    }
    const lockPath = join(getRuntimeStateDir(resolveBaseDir(config), team.teamRunId), "state.lock")
    return withLock(lockPath, apply, { ownerTag: "atomic-workspace-tool" })
  }
  return apply()
}

function readQueuedPhase(queued: unknown): string | undefined {
  if (typeof queued !== "object" || queued === null || !("item" in queued)) return undefined
  const item = (queued as { item?: unknown }).item
  if (typeof item !== "object" || item === null || !("phase" in item)) return undefined
  const phase = (item as { phase?: unknown }).phase
  return typeof phase === "string" ? phase : undefined
}

export async function executeFinishRun(input: {
  readonly runId: string | undefined
  readonly workspaceIds: readonly string[] | undefined
  readonly runtime?: ActiveAtomicRuntime
  readonly scope: WorkspaceScope
  readonly service: WorkspaceService
  readonly config: TeamModeConfig | undefined
  readonly ctx: ToolContext
}): Promise<string> {
  const { runId, workspaceIds, runtime, scope, service, config, ctx } = input
  if (typeof runId !== "string" || !runIdPattern.test(runId)) {
    throw new AtomicError("invalid_input", {
      operation: "finish_run",
      sideEffectsPossible: false,
      message: "finish_run requires a valid run_id.",
    })
  }
  if (scope.workspace) {
    throw new AtomicError("unauthorized", {
      operation: "finish_run",
      sideEffectsPossible: false,
      message: "Only the run's lead session can finalize it from canonical.",
    })
  }
  let resolvedWorkspaces: string[] = []
  if (workspaceIds !== undefined) {
    if (!Array.isArray(workspaceIds) || workspaceIds.some((entry) => !workspaceIdPattern.test(entry))) {
      throw new AtomicError("invalid_input", {
        operation: "finish_run",
        sideEffectsPossible: false,
        message: "workspace_ids must contain valid Atomic workspace identifiers.",
      })
    }
    for (const entry of workspaceIds) {
      const child = await service.load(entry)
      if (!leadOwnsWorkspace(child, ctx.sessionID) || child.run_id !== runId) {
        throw new AtomicError("unauthorized", {
          operation: "finish_run",
          sideEffectsPossible: false,
          message: "Only the run's lead session can finalize its workspaces.",
        })
      }
    }
    resolvedWorkspaces = [...workspaceIds]
  } else if (config?.enabled === true) {
    const team = (await listActiveTeams(config)).find((entry) => entry.teamRunId === runId)
    if (team !== undefined) {
      if (team.leadSessionId !== ctx.sessionID) {
        throw new AtomicError("unauthorized", {
          operation: "finish_run",
          sideEffectsPossible: false,
          message: "Only the run's lead session can finalize it from canonical.",
        })
      }
      const state = await loadRuntimeState(team.teamRunId, config)
      resolvedWorkspaces = state.members.flatMap((member) =>
        member.atomic_workspace?.run_id === runId ? [member.atomic_workspace.workspace_id] : [],
      )
    }
  }
  if (resolvedWorkspaces.length === 0) {
    throw new AtomicError("invalid_input", {
      operation: "finish_run",
      sideEffectsPossible: false,
      message: "finish_run requires at least one integrated workspace_id belonging to the run.",
    })
  }
  await ctx.ask({
    permission: "atomic_workspace",
    patterns: [scope.repository],
    always: [],
    metadata: { operation: "finish_run", run_id: runId },
  })
  const audit = runtime?.settings?.isolation?.audit
  const request = {
    runId,
    sessionId: ctx.sessionID,
    workspaces: resolvedWorkspaces,
    explicit: true,
    ...(audit !== undefined ? { audit } : {}),
  }
  const finishRunDetailed = service.finishRunDetailed
  if (finishRunDetailed !== undefined) {
    const detailed = await runWithTeamLock(config, ctx.sessionID, { runId }, () => finishRunDetailed(request))
    return JSON.stringify({
      run_id: runId,
      workspaces: resolvedWorkspaces,
      outcome: detailed.status,
      ...(detailed.status === "promoted" && detailed.auditSummary !== undefined
        ? { auditSummary: detailed.auditSummary }
        : {}),
      ...(detailed.status === "review_required"
        ? {
            ...(detailed.reason !== undefined ? { reason: detailed.reason } : {}),
            ...(detailed.auditSummary !== undefined ? { auditSummary: detailed.auditSummary } : {}),
            ...(detailed.reviewReport !== undefined ? { reviewReport: detailed.reviewReport } : {}),
            ...(detailed.violations !== undefined ? { violations: detailed.violations } : {}),
            ...(detailed.triage !== undefined ? { triage: detailed.triage } : {}),
            ...(detailed.triage_code !== undefined ? { triage_code: detailed.triage_code } : {}),
            ...(detailed.triage_review_target !== undefined
              ? { triage_review_target: detailed.triage_review_target }
              : {}),
          }
        : {}),
    })
  }
  const outcome = await runWithTeamLock(config, ctx.sessionID, { runId }, () => service.finishRun(request))
  return JSON.stringify({ run_id: runId, workspaces: resolvedWorkspaces, outcome })
}

export async function executeRemediateWorkspace(input: {
  readonly id: string | undefined
  readonly remediates: string | undefined
  readonly runId: string | undefined
  readonly runtime: ActiveAtomicRuntime
  readonly scope: WorkspaceScope
  readonly service: WorkspaceService
  readonly config: TeamModeConfig | undefined
  readonly ctx: ToolContext
}): Promise<string> {
  const { id, remediates, runId, runtime, scope, service, config, ctx } = input
  const targetId = remediates ?? id
  if (typeof targetId !== "string" || !workspaceIdPattern.test(targetId)) {
    throw new AtomicError("invalid_input", {
      operation: "remediate",
      sideEffectsPossible: false,
      message: "remediate requires a valid workspace_id or remediates identifier.",
    })
  }
  const original = await service.load(targetId)
  if (scope.workspace || !leadOwnsWorkspace(original, ctx.sessionID)) {
    throw new AtomicError("unauthorized", {
      operation: "remediate",
      sideEffectsPossible: false,
      message: "Only the workspace's lead session can remediate it from canonical.",
    })
  }
  const targetRunId = runId ?? original.run_id
  if (!targetRunId || !runIdPattern.test(targetRunId) || original.run_id !== targetRunId) {
    throw new AtomicError("invalid_input", {
      operation: "remediate",
      sideEffectsPossible: false,
      message: "Remediation requires a workspace belonging to an Atomic run.",
    })
  }
  const queued = runtime.backend.inspectRunChild ? await runtime.backend.inspectRunChild(targetId) : null
  const queuedPhase = readQueuedPhase(queued)
  if (queuedPhase !== undefined && queuedPhase !== "remediation") {
    throw new AtomicError("invalid_input", {
      operation: "remediate",
      sideEffectsPossible: false,
      message: "Workspace is not awaiting remediation.",
    })
  }
  await ctx.ask({
    permission: "atomic_workspace",
    patterns: [scope.repository],
    always: [],
    metadata: { operation: "remediate", workspace_id: targetId, run_id: targetRunId },
  })
  const prepared = await runWithTeamLock(config, ctx.sessionID, { runId: targetRunId }, () =>
    service.prepare({
      cwd: ctx.directory,
      runId: targetRunId,
      remediates: targetId,
      sessionId: `${ctx.sessionID}:team:${randomUUID()}`,
      recorderSessionId: ctx.sessionID,
      executor: "opencode",
      workItem: original.work_item,
      leaseSeconds: runtime.leaseSeconds,
      handoff: configuredSandboxHandoff(runtime.settings?.isolation),
    }),
  )
  return JSON.stringify({
    run_id: targetRunId,
    remediates: targetId,
    cwd: prepared.cwd,
    descriptor: prepared.descriptor,
  })
}
