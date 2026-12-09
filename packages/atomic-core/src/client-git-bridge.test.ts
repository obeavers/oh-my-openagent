import { describe, expect, test } from "bun:test"

import { createReplaySpawn, exited, readFixture } from "./__fixtures__/replay-spawn"
import { AtomicError, atomicOperationMutates, createAtomicClient } from "./index"
import type { AtomicSpawnOutcome, AtomicSpawnRequest } from "./process"

const SUPPORTED = { major: 0, minor: 22, patch: 1, text: "0.22.1" }
const DEGRADED = { major: 0, minor: 24, patch: 0, text: "0.24.0" }
const call = { cwd: "/tmp/atomic-fixture/repo" }

function clientRouting(respond: (request: AtomicSpawnRequest) => AtomicSpawnOutcome, version = SUPPORTED) {
  const replay = createReplaySpawn(respond)
  const client = createAtomicClient({
    executable: "/opt/atomic/bin/atomic",
    spawn: replay.spawn,
    environment: {},
    version,
  })
  return { client, requests: replay.requests }
}

async function rejection(promise: Promise<unknown>): Promise<AtomicError> {
  const error = await promise.then(
    () => undefined,
    (reason: unknown) => reason,
  )
  if (!(error instanceof AtomicError)) throw new Error(`expected an AtomicError, got ${String(error)}`)
  return error
}

describe("atomic client git bridge", () => {
  test("#given the 0.22.1 dry-run stream #when previewing an import #then the count and branch are typed and nothing mutates", async () => {
    // given
    const { client, requests } = clientRouting(() => exited(readFixture("git-import-preview.txt")), DEGRADED)

    // when
    const preview = await client.gitImportPreview(call)

    // then
    expect(preview).toEqual({ branch: "main", commits: 2 })
    expect(requests.map((request) => request.args)).toEqual([
      ["git", "import", "--no-color", "--with-crdt", "--dry-run"],
    ])
    expect(atomicOperationMutates("atomic_git_bridge", { operation: "preview" })).toBe(false)
  })

  test("#given the 0.22.1 import stream #when importing the previewed branch #then the receipt names that branch", async () => {
    // given
    const { client, requests } = clientRouting(() => exited(readFixture("git-import.txt")))

    // when
    const receipt = await client.gitImport({ ...call, branch: "main" })

    // then
    expect(receipt).toEqual({ branch: "main", commits: 2 })
    expect(requests[0]?.args).toEqual(["git", "import", "--no-color", "--with-crdt", "--branch=main"])
    expect(atomicOperationMutates("atomic_git_bridge", { operation: "import", confirm: true })).toBe(true)
  })

  test("#given an import receipt for another branch #when the requested branch differs #then the outcome is indeterminate", async () => {
    // given
    const { client } = clientRouting(() => exited(readFixture("git-import.txt")))

    // when
    const error = await rejection(client.gitImport({ ...call, branch: "release" }))

    // then
    expect([error.code, error.sideEffectsPossible]).toEqual(["operation_indeterminate", true])
  })

  test("#given a degraded release whose help lacks the import flags #when importing #then only the help probe runs and the import is refused", async () => {
    // given
    const { client, requests } = clientRouting(() => exited(readFixture("git-import.txt")), DEGRADED)

    // when
    const error = await rejection(client.gitImport({ ...call, branch: "main" }))

    // then
    expect(error.code).toBe("version_unsupported")
    expect(requests.map((request) => request.args)).toEqual([["git", "import", "--help"]])
  })

  test("#given the 0.22.1 verify stream #when verifying the shim #then the verified receipt is typed", async () => {
    // given
    const { client, requests } = clientRouting(() => exited(readFixture("git-shim-verify.txt")), DEGRADED)

    // when
    const verification = await client.gitShimVerify(call)

    // then
    expect(verification).toEqual({ verified: true })
    expect(requests[0]?.args).toEqual(["git", "shim", "verify", "--no-color"])
    expect(atomicOperationMutates("atomic_git_bridge", { operation: "verify" })).toBe(false)
  })

  test.each<[string, boolean]>([
    ["git-shim-reconcile.txt", true],
    ["git-shim-reconcile-noop.txt", false],
  ])("#given the %s stream #when reconciling #then reconciled is %p", async (fixture, reconciled) => {
    // given
    const { client, requests } = clientRouting(() => exited(readFixture(fixture)))

    // when
    const result = await client.gitShimReconcile(call)

    // then
    expect(result).toEqual({ reconciled })
    expect(requests[0]?.args).toEqual(["git", "shim", "reconcile", "--no-color"])
  })

  test("#given the 0.22.1 publish stream #when publishing a draft #then the view, branch and commit are typed", async () => {
    // given
    const { client, requests } = clientRouting(() => exited(readFixture("git-shim-publish.txt")))

    // when
    const publication = await client.gitShimPublish({
      ...call,
      view: "omo-run-bridge-fixture",
      branch: "bridge/fixture",
    })

    // then
    expect(publication).toEqual({
      view: "omo-run-bridge-fixture",
      branch: "bridge/fixture",
      commit: "9aa8b1dbe2ae01f94f5451d15d6cb8136b7d417a",
    })
    expect(requests[0]?.args).toEqual([
      "git",
      "shim",
      "publish",
      "--no-color",
      "--branch=bridge/fixture",
      "--",
      "omo-run-bridge-fixture",
    ])
    expect(atomicOperationMutates("atomic_git_bridge", { operation: "publish" })).toBe(true)
  })

  test("#given a publish receipt for another branch #when the request differs #then the outcome is indeterminate", async () => {
    // given
    const { client } = clientRouting(() => exited(readFixture("git-shim-publish.txt")))

    // when
    const error = await rejection(client.gitShimPublish({ ...call, view: "omo-run-bridge-fixture", branch: "other" }))

    // then
    expect([error.code, error.sideEffectsPossible]).toEqual(["operation_indeterminate", true])
  })

  test("#given a stream outside the pinned contract #when verifying #then the response is invalid", async () => {
    // given
    const { client } = clientRouting(() => exited("✓ layer worktree: physical worktree matches\n"))

    // when
    const error = await rejection(client.gitShimVerify(call))

    // then
    expect([error.code, error.sideEffectsPossible]).toEqual(["invalid_response", false])
  })

  test("#given verify output with ANSI codes and trailing info note #when verifying #then verification succeeds", async () => {
    // given
    const output = [
      "\u001b[32m✓\u001b[0m layer worktree: physical worktree matches",
      "\u001b[32m✓ Git HEAD matches the current Atomic view (dev)\u001b[0m",
      "ℹ verified in 12ms",
    ].join("\n")
    const { client } = clientRouting(() => exited(output))

    // when
    const verified = await client.gitShimVerify(call)

    // then
    expect(verified).toEqual({ verified: true })
  })

  test("#given verify output containing a failed layer #when verifying #then the response is rejected", async () => {
    // given
    const output = ["✗ layer worktree: physical worktree differs", "✓ Git HEAD matches the current Atomic view"].join(
      "\n",
    )
    const { client } = clientRouting(() => exited(output))

    // when
    const error = await rejection(client.gitShimVerify(call))

    // then
    expect(error.code).toBe("invalid_response")
  })
})
