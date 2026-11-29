import { expect, test } from "bun:test"
import { ownsWorkspaceSession, workspaceOwnerSession } from "./workspace-owner"

test("#given one team lead #when two members and a replacement allocate #then each has a distinct matching lifecycle owner", () => {
  // given
  const team = "8f229093-f02d-455f-a368-5b8e5c127cb6"
  const alpha = { team, member: "A" }
  const beta = { team, member: "B" }
  const initial = "020dd197-292e-4c12-97bb-be41ad52c3d7"
  const replacement = "413305e6-b8da-42dd-a7ec-b3e3ca17bc7c"

  // when
  const [first, peer, next] = [
    workspaceOwnerSession(alpha, initial),
    workspaceOwnerSession(beta, initial),
    workspaceOwnerSession(alpha, replacement),
  ] as const

  // then
  expect(new Set([first, peer, next]).size).toBe(3)
  expect([first, peer, next].map((owner) => ownsWorkspaceSession(alpha, owner))).toEqual([true, false, true])
  expect([first, peer, next].map((owner) => ownsWorkspaceSession(beta, owner))).toEqual([false, true, false])
})
