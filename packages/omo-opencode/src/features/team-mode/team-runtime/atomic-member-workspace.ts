import { randomUUID } from "node:crypto"
import { homedir } from "node:os"
import { resolve } from "node:path"
import {
  AtomicError,
  configuredSandboxHandoff,
  createAtomicRecordingGuard,
  type AtomicWorkspaceDescriptor,
  type AtomicWorkspaceService,
} from "@oh-my-opencode/atomic-core"
import type { PluginContext } from "../../../plugin/types"
import { log } from "../../../shared/logger"
import type { ActiveAtomicRuntime } from "../../atomic/runtime"
import { drainSession } from "../../atomic/workspace-recording"
import type { BackgroundManager } from "../../background-agent/manager"
import type { RuntimeStateMember } from "../types"
import { cleanupAtomicRunView } from "./atomic-run-view-cleanup"

export type TeamAtomicWorkspaces = Omit<ReturnType<typeof createTeamAtomicWorkspaces>, "service" | "cleanupRunView"> & {
  readonly cleanupRunView?: (runId: string) => Promise<void>
  readonly service: () => Promise<
    Pick<AtomicWorkspaceService, "load" | "promote" | "cleanup" | "integrate" | "finishRun" | "prepare"> &
      Partial<Pick<AtomicWorkspaceService, "finishRunDetailed">>
  >
}

const lifecycleSessionPrefix = (leadSessionId: string) => `${leadSessionId}:team:`

export function leadOwnsWorkspace(workspace: AtomicWorkspaceDescriptor, leadSessionId: string) {
  return (
    workspace.executor === "opencode" &&
    (workspace.session_id.startsWith(lifecycleSessionPrefix(leadSessionId)) ||
      workspace.session_id.startsWith(`${leadSessionId}:task:`))
  )
}

export function memberWorkspaceDirectory(member: Pick<RuntimeStateMember, "atomic_workspace" | "worktreePath">) {
  const workspace = member.atomic_workspace
  return workspace === undefined ? member.worktreePath : resolve(workspace.sandbox_dir, workspace.relative_cwd)
}

export function createTeamAtomicWorkspaces(runtime: ActiveAtomicRuntime, ctx: PluginContext) {
  const { client } = ctx
  const refusal = (message: string, code: AtomicError["code"] = "invalid_input") =>
    new AtomicError(code, { operation: "team workspace", message, sideEffectsPossible: false })

  async function startTeam(cwd: string, leadSessionId: string) {
    if (!runtime.teamIsolation || !runtime.workspaceActive)
      throw refusal(
        "Atomic team isolation needs a supported CLI, identity and enabled recorder.",
        runtime.mutationRefusal ?? "unsupported_capability",
      )
    const scope = await runtime.scope(cwd)
    if (scope.workspace !== undefined) throw refusal("Start isolated teams from the canonical checkout.")
    const owner = await runtime.recordingOwner(client, cwd)
    if (owner === "external") {
      const error = refusal(
        "External OpenCode recording cannot settle team sandboxes. Using legacy member directories.",
        "unsupported_capability",
      )
      log("[atomic] OpenCode team workspace unavailable", { code: error.code, message: error.message })
      return { kind: "legacy" as const, code: error.code, message: error.message }
    }
    if (owner !== "omo")
      throw refusal("Set up a healthy OpenCode recorder before creating isolated members.", "recording_owner_conflict")
    const operations = await runtime.sessionOperations(leadSessionId)
    let workItem = operations.assignedIntent()
    if (!workItem && runtime.settings.isolation.intent_policy === "auto_kickoff" && runtime.kickoffIntent) {
      workItem = await runtime
        .kickoffIntent(leadSessionId, `Team work in ${cwd}`, cwd, client)
        .catch((error: unknown) => {
          log("[atomic] Team workspace auto-kickoff intent failed", {
            leadSessionId,
            code: error instanceof AtomicError ? error.code : "unexpected_error",
          })
          return undefined
        })
    }
    const intents = await runtime.ready.client.intentList({ cwd })
    if (!workItem || !intents.some((intent) => intent.id === workItem && intent.status === "in_progress")) {
      throw refusal("Use atomic_intent new and start before creating isolated members.")
    }
    log("[atomic] Team worktreePath requests isolation; the configured destination is ignored.")
    const service = await runtime.workspaceService()
    return {
      kind: "atomic" as const,
      createRun: (runId: string, expectedChildren: number) =>
        service.createRun({
          cwd,
          sessionId: leadSessionId,
          runId,
          workItem,
          expectedChildren,
          promotion: runtime.settings.isolation.promotion,
        }),
      prepare: (runId: string) =>
        service.prepare({
          // Atomic lifecycle begin replaces the previous run for the same owner session.
          cwd,
          runId,
          sessionId: `${lifecycleSessionPrefix(leadSessionId)}${randomUUID()}`,
          recorderSessionId: leadSessionId,
          executor: "opencode",
          workItem,
          leaseSeconds: runtime.leaseSeconds,
          handoff: configuredSandboxHandoff(runtime.settings?.isolation),
        }),
    }
  }

  async function attach(workspace: AtomicWorkspaceDescriptor, sessionId: string) {
    const service = await runtime.workspaceService()
    const current = await service.load(workspace.workspace_id)
    const child = current.owner.child
    if (child !== undefined && (child.kind !== "host-session" || child.session_path !== sessionId)) {
      throw refusal(
        "The previous member session needs settlement before this workspace can be reused.",
        "cleanup_incomplete",
      )
    }
    return service.setChild(workspace.workspace_id, {
      kind: "host-session",
      socket: ctx.serverUrl?.origin ?? "opencode",
      session_path: sessionId,
    })
  }

  async function stop(
    id: string,
    member: {
      readonly sessionId?: string
      readonly taskId?: string
      readonly neverLaunched?: boolean
      readonly deletedSession?: string
      readonly cancelTask?: BackgroundManager["cancelTask"]
    },
  ) {
    const service = await runtime.workspaceService()
    const workspace = await service.load(id)
    if (workspace.lifecycle_ended) return
    const child = workspace.owner.child
    const sessionId = child?.kind === "host-session" ? child.session_path : member.sessionId
    await service.stop(id, async () => {
      if (sessionId !== undefined) {
        const cancelled =
          member.taskId !== undefined &&
          (await member.cancelTask?.(member.taskId, {
            source: "team-atomic-settlement",
            skipNotification: true,
          }))
        if (!cancelled && !(child?.kind === "host-session" && child.session_path === member.deletedSession)) {
          const statuses = await client.session.status({
            query: { directory: workspace.sandbox_dir },
            signal: AbortSignal.timeout(3000),
          })
          const status = statuses.data?.[sessionId]
          const session = await client.session.get({
            path: { id: sessionId },
            query: { directory: workspace.sandbox_dir },
            signal: AbortSignal.timeout(3000),
          })
          const directory = session.data?.directory
          if (
            !statuses.data ||
            !directory ||
            (status !== undefined && status.type !== "idle") ||
            (await runtime.scope(directory)).workspace?.workspace_id !== id
          ) {
            throw refusal("member_not_idle", "cleanup_incomplete")
          }
        }
        const receipt = await drainSession(sessionId, { timeoutMs: runtime.settings.recording.timeout_ms })
        if (receipt.kind !== "drained") throw refusal(receipt.reason, "cleanup_incomplete")
        log("[atomic] Workspace recording drained", { workspaceId: id, sessionId, verbs: receipt.verbs })
      } else if (!member.neverLaunched) {
        throw refusal("missing_child_session", "cleanup_incomplete")
      }
      const status = await runtime.ready.client.status({ cwd: workspace.sandbox_dir })
      if (!status.clean || status.entries.length !== 0) throw refusal("unrecorded_changes", "cleanup_incomplete")
    })
  }

  async function settleCompleted(id: string, sessionId: string) {
    const service = await runtime.workspaceService()
    const source = await service.load(id)
    if (source.owner.child?.kind !== "host-session" || source.owner.child.session_path !== sessionId)
      throw refusal("Deleted session does not own this workspace.")
    await stop(id, { sessionId, deletedSession: sessionId })
    return service.integrate(id)
  }

  async function finishTeamRun(runId: string, leadSessionId: string, workspaces: readonly string[]) {
    const service = await runtime.workspaceService()
    const audit = runtime.settings?.isolation?.audit
    return service.finishRun({
      runId,
      sessionId: leadSessionId,
      workspaces,
      ...(audit !== undefined ? { audit } : {}),
    })
  }

  async function list(leadSessionId: string): Promise<AtomicWorkspaceDescriptor[]> {
    const guard = await createAtomicRecordingGuard({
      client: runtime.ready.client,
      home: homedir(),
      repository: runtime.ready.repositoryRoot,
      sandboxRoot: runtime.settings.isolation.sandbox_root,
    })
    const owned: AtomicWorkspaceDescriptor[] = []
    for (const id of await guard.store.ids()) {
      try {
        const descriptor = await guard.store.load(id)
        if (leadOwnsWorkspace(descriptor, leadSessionId)) owned.push(descriptor)
      } catch (error) {
        log("[atomic] Skipping unreadable workspace descriptor during list", {
          workspaceId: id,
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }
    return owned
  }

  const cleanupRunView = (runId: string) => cleanupAtomicRunView(runtime, runId)

  return {
    startTeam,
    attach,
    stop,
    settleCompleted,
    finishTeamRun,
    cleanupRunView,
    list,
    service: runtime.workspaceService,
  }
}
