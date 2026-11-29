import { describe, expect, test } from "bun:test"
import type { OmoAtomicSettingsLayer } from "@oh-my-opencode/omo-config-core"

import { createAtomicGitBridgeTools } from "./git-bridge-tool"

const ENABLED: OmoAtomicSettingsLayer = { enabled: true, git_bridge: { enabled: true } }

function context(ask: () => Promise<void>) {
  return {
    sessionID: "ses_fixture",
    messageID: "msg_fixture",
    agent: "sisyphus",
    directory: "/tmp/atomic-bridge-fixture",
    worktree: "/tmp/atomic-bridge-fixture",
    abort: new AbortController().signal,
    metadata: () => undefined,
    ask,
  }
}

async function run(input: Record<string, unknown>, ask: () => Promise<void>) {
  const bridge = createAtomicGitBridgeTools(ENABLED)["atomic_git_bridge"]
  if (bridge === undefined) throw new Error("atomic_git_bridge did not register")
  const output = await bridge.execute(input, context(ask))
  return JSON.parse(typeof output === "string" ? output : output.output) as { error?: { code: string } }
}

describe("createAtomicGitBridgeTools", () => {
  test.each<[string, OmoAtomicSettingsLayer | undefined]>([
    ["no atomic block", undefined],
    ["Atomic without the bridge", { enabled: true }],
    ["the bridge without Atomic", { git_bridge: { enabled: true } }],
    ["the bridge explicitly off", { enabled: true, git_bridge: { enabled: false } }],
  ])("#given %s #when building the tool record #then no bridge tool registers", (_, layer) => {
    expect(createAtomicGitBridgeTools(layer)).toEqual({})
  })

  test("#given Atomic and the bridge enabled #when building the tool record #then atomic_git_bridge registers", () => {
    expect(Object.keys(createAtomicGitBridgeTools(ENABLED))).toEqual(["atomic_git_bridge"])
  })

  test.each<[string, Record<string, unknown>]>([
    ["an import without confirmation", { operation: "import" }],
    ["a publish outside the workspace namespace", { operation: "publish", view: "main", branch: "bridge/out" }],
  ])("#given %s #when executed #then it fails as invalid input before asking permission", async (_, input) => {
    // given
    let asked = 0

    // when
    const result = await run(input, async () => {
      asked += 1
    })

    // then
    expect(result.error?.code).toBe("invalid_input")
    expect(asked).toBe(0)
  })

  test("#given a well-formed publish #when executed #then permission is requested before anything runs", async () => {
    // given
    const permission = new Error("permission denied by fixture")

    // when
    const draft = "atomic-0123456789abcdef0123456789abcdef"
    const outcome = await run({ operation: "publish", view: draft, branch: "bridge/out" }, async () => {
      throw permission
    }).then(
      () => "resolved",
      (error: unknown) => error,
    )

    // then
    expect(outcome).toBe(permission)
  })
})
