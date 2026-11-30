import type { TeamAtomicWorkspaces } from "../../features/team-mode/team-runtime/atomic-member-workspace"
import type { TeamModeConfig } from "../../config/schema/team-mode"
import { findResolvedMemberSession } from "../../features/team-mode/member-session-resolution"
import { loadRuntimeState, transitionRuntimeState } from "../../features/team-mode/team-state-store/store"
import type { RuntimeStateMember } from "../../features/team-mode/types"
import { resolveSessionEventID } from "../../shared/event-session-id"
import { log } from "../../shared/logger"

type HookInput = { event: { type: string; properties?: unknown } }
export type HookImpl = (input: HookInput) => Promise<void>

type MemberStatus = RuntimeStateMember["status"]

const IDLE_TRANSITION_SOURCE_STATUSES: ReadonlySet<MemberStatus> = new Set(["running"])
const COMPLETED_TRANSITION_SOURCE_STATUSES: ReadonlySet<MemberStatus> = new Set(["running", "idle", "pending"])

function getSessionIDFromIdleEvent(properties: unknown): string | undefined {
  return resolveSessionEventID(properties)
}

function getSessionIDFromDeletedEvent(properties: unknown): string | undefined {
  return resolveSessionEventID(properties)
}

async function transitionMemberStatus(
  runtimeMember: { teamRunId: string; memberName: string },
  allowedSources: ReadonlySet<MemberStatus>,
  nextStatus: MemberStatus,
  config: TeamModeConfig,
  sessionID: string,
  eventLabel: string,
  atomic?: TeamAtomicWorkspaces,
): Promise<void> {
  const runtimeState = await loadRuntimeState(runtimeMember.teamRunId, config)
  const currentEntry = runtimeState.members.find((member) => member.name === runtimeMember.memberName)
  if (currentEntry === undefined) return
  if (!allowedSources.has(currentEntry.status)) return

  const workspace =
    nextStatus === "completed" && currentEntry.atomic_workspace?.run_id
      ? await atomic?.settleCompleted(currentEntry.atomic_workspace.workspace_id, sessionID)
      : undefined
  if (nextStatus === "completed" && currentEntry.atomic_workspace?.run_id && !workspace) return
  const updatedState = await transitionRuntimeState(
    runtimeState.teamRunId,
    (currentRuntimeState) => ({
      ...currentRuntimeState,
      members: currentRuntimeState.members.map((member) =>
        member.name === runtimeMember.memberName
          ? { ...member, status: nextStatus, ...(workspace ? { atomic_workspace: workspace } : {}) }
          : member,
      ),
    }),
    config,
  )

  if (
    nextStatus === "completed" &&
    workspace?.phase === "integrated" &&
    updatedState.atomic_run_view &&
    updatedState.leadSessionId &&
    atomic?.finishTeamRun
  ) {
    const runWorkspaces = updatedState.members.flatMap((member) =>
      member.atomic_workspace?.run_id === updatedState.teamRunId ? [member.atomic_workspace] : [],
    )
    if (runWorkspaces.length > 0 && runWorkspaces.every((entry) => entry.phase === "integrated")) {
      try {
        const outcome = await atomic.finishTeamRun(
          updatedState.teamRunId,
          updatedState.leadSessionId,
          runWorkspaces.map((entry) => entry.workspace_id),
        )
        log("team atomic run finished", {
          event: "team-mode-atomic-run-finished",
          teamRunId: updatedState.teamRunId,
          outcome,
        })
      } catch (error) {
        log("team atomic run finish deferred", {
          event: "team-mode-atomic-run-finish-error",
          teamRunId: updatedState.teamRunId,
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }
  }

  log(`team member ${eventLabel}`, {
    event: `team-mode-member-${eventLabel}`,
    teamRunId: runtimeState.teamRunId,
    teamName: runtimeState.teamName,
    memberName: runtimeMember.memberName,
    sessionID,
    previousStatus: currentEntry.status,
    nextStatus,
  })
}

export function createTeamMemberStatusHandler(config: TeamModeConfig, atomic?: TeamAtomicWorkspaces): HookImpl {
  return async ({ event }: HookInput): Promise<void> => {
    if (event.type === "session.idle") {
      const sessionID = getSessionIDFromIdleEvent(event.properties)
      if (!sessionID) return
      try {
        const runtimeMember = await findResolvedMemberSession(sessionID, config, "team member status handler")
        if (runtimeMember === null) return
        await transitionMemberStatus(runtimeMember, IDLE_TRANSITION_SOURCE_STATUSES, "idle", config, sessionID, "idled")
      } catch (error) {
        log("team member status handler failed on session.idle", {
          event: "team-mode-member-status-handler-error",
          sessionID,
          error: error instanceof Error ? error.message : String(error),
        })
      }
      return
    }

    if (event.type === "session.deleted") {
      const sessionID = getSessionIDFromDeletedEvent(event.properties)
      if (!sessionID) return
      try {
        const runtimeMember = await findResolvedMemberSession(sessionID, config, "team member status handler")
        if (runtimeMember === null) return
        await transitionMemberStatus(
          runtimeMember,
          COMPLETED_TRANSITION_SOURCE_STATUSES,
          "completed",
          config,
          sessionID,
          "completed",
          atomic,
        )
      } catch (error) {
        log("team member status handler failed on session.deleted", {
          event: "team-mode-member-status-handler-error",
          sessionID,
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }
  }
}
