import { randomUUID } from "node:crypto"
import { realpath, rm } from "node:fs/promises"
import { homedir } from "node:os"
import { isAbsolute, join, relative, sep } from "node:path"
import type { AtomicWorkspaceDescriptor } from "@oh-my-opencode/atomic-core"

import type { Message, RuntimeState } from "../types"
import type { TeamAtomicWorkspaces } from "./atomic-member-workspace"

export type RetainedTeamWorkspace = { readonly id: string; readonly reason: string }

export async function cleanupAtomicMemberWorkspace(
  member: {
    readonly atomic_workspace: AtomicWorkspaceDescriptor
    readonly sessionId?: string
    readonly neverLaunched?: boolean
  },
  atomic?: TeamAtomicWorkspaces,
): Promise<RetainedTeamWorkspace | undefined> {
  const id = member.atomic_workspace.workspace_id
  if (!atomic) return { id, reason: "atomic_workspace_provider_unavailable" }
  try {
    await atomic.stop(id, member)
    const service = await atomic.service()
    const result = await service.cleanup(id)
    if (result.kind === "retained") return { id, reason: result.reason }
  } catch (error) {
    return { id, reason: error instanceof Error ? error.message : String(error) }
  }
}

export const DELETABLE_MEMBER_STATUSES = new Set<RuntimeState["members"][number]["status"]>([
  "completed",
  "shutdown_approved",
  "errored",
])

export function createShutdownMessage(from: string, to: string, kind: Message["kind"], body: string): Message {
  return {
    version: 1,
    messageId: randomUUID(),
    from,
    to,
    kind,
    body,
    timestamp: Date.now(),
  }
}

export function getRuntimeMember(runtimeState: RuntimeState, memberName: string): RuntimeState["members"][number] {
  const member = runtimeState.members.find((candidate) => candidate.name === memberName)
  if (!member) {
    throw new Error(`unknown member '${memberName}'`)
  }

  return member
}

export function getLeadMemberName(runtimeState: RuntimeState): string {
  const leadMember = runtimeState.members.find((member) => member.agentType === "leader")
  if (!leadMember) {
    throw new Error(`team '${runtimeState.teamRunId}' is missing a lead member`)
  }

  return leadMember.name
}

export function createSendContext(
  runtimeState: RuntimeState,
  senderName: string,
): { isLead: boolean; activeMembers: string[] } {
  const sender = getRuntimeMember(runtimeState, senderName)
  return {
    isLead: sender.agentType === "leader",
    activeMembers: runtimeState.members.map((member) => member.name),
  }
}

export function findLatestShutdownRequestIndex(
  runtimeState: RuntimeState,
  memberName: string,
  requesterName?: string,
): number {
  for (let index = runtimeState.shutdownRequests.length - 1; index >= 0; index -= 1) {
    const shutdownRequest = runtimeState.shutdownRequests[index]
    if (shutdownRequest.memberId !== memberName) continue
    if (requesterName !== undefined && shutdownRequest.requesterName !== requesterName) continue
    return index
  }

  return -1
}

export async function removeWorktrees(memberPaths: Array<string | undefined>): Promise<string[]> {
  const removedWorktrees: string[] = []

  for (const memberPath of new Set(memberPaths)) {
    if (!memberPath) continue
    const canonicalHome = await realpath(homedir())
    const atomicRoot = join(canonicalHome, ".omo", "atomic")
    const destination = await realpath(memberPath).catch((error: unknown) => {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return memberPath
      throw error
    })
    const within = (root: string, path: string) => {
      const rel = relative(root, path)
      return !isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`)
    }
    if (within(atomicRoot, destination) || within(destination, atomicRoot)) {
      throw new Error("Legacy member cleanup cannot remove an Atomic workspace or its parent.")
    }
    await rm(memberPath, { recursive: true, force: true })
    removedWorktrees.push(memberPath)
  }

  return removedWorktrees
}
