import * as z from "zod"
import { digest } from "./runtime-state"

type TeamMember = { readonly team: string; readonly member: string }
const allocation = z.uuid()

function ownerPrefix({ team, member }: TeamMember) {
  return `codex-team:${team}:${digest(member)}:`
}

export function teamRunOwnerSession(team: string) {
  return `codex-team-run:${team}`
}

export function workspaceOwnerSession(owner: TeamMember, nonce: string) {
  return `${ownerPrefix(owner)}${nonce}`
}

export function ownsWorkspaceSession(owner: TeamMember, session: string) {
  const prefix = ownerPrefix(owner)
  // The previous team/member ID format is readable for recovery only.
  return (
    session === `${owner.team}:${owner.member}` ||
    (session.startsWith(prefix) && allocation.safeParse(session.slice(prefix.length)).success)
  )
}
