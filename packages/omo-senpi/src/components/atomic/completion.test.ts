import { describe, expect, test } from "bun:test"
import {
  atomicCompletionOverrideCommand,
  type AtomicClient,
  type AtomicWorkspaceService,
} from "@oh-my-opencode/atomic-core"

import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { FakeExtensionAPI } from "../../../test-support/fake-extension-api"
import { registerSenpiCompletion } from "./completion"
import registerStandaloneAtomicExtension from "./runtime"

const CWD = "/repo"

describe("registerSenpiCompletion command UI output", () => {
  test("#given an interactive host #when /atomic-complete-override refuses or approves #then ui.notify reports the visible status", async () => {
    // given
    const pi = new FakeExtensionAPI()
    let approveResult = true
    const notifications: Array<{ message: string; level: string }> = []
    const completionService = {
      inspect: async () => ({
        intent: "INT-1",
        status: "blocked",
        retained: 1,
        indeterminate: 0,
        overridden: false,
        blockerRevision: "rev-1",
        blockers: [],
      }),
      approve: async () => approveResult,
    } as unknown as AtomicWorkspaceService["completion"]
    const client = {
      intentList: async () => [{ id: "INT-1", status: "in_progress" }],
    } as unknown as AtomicClient
    registerSenpiCompletion(pi, {
      cwd: CWD,
      completion: async () => completionService,
      client,
      repository: CWD,
    })
    const handler = pi.commands.find((entry) => entry.name === atomicCompletionOverrideCommand)?.options["handler"] as (
      args: string,
      host: unknown,
    ) => Promise<string>
    const host = (intent: string | undefined) => ({
      cwd: CWD,
      agentDir: "/agent",
      sessionManager: {
        getSessionId: () => "sess-1",
        getEntries: () =>
          intent === undefined ? [] : [{ type: "custom", customType: "omo-atomic:intent", data: intent }],
        getBranch: () => [],
      },
      ui: {
        setStatus: () => {},
        notify: (message: string, level: string) => {
          notifications.push({ message, level })
        },
      },
    })

    // when
    const revision = "a".repeat(64)
    const refusedUnbound = await handler(`INT-1 ${revision}`, host(undefined))
    const approved = await handler(`INT-1 ${revision}`, host("INT-1"))
    approveResult = false
    const refusedStale = await handler(`INT-1 ${revision}`, host("INT-1"))

    // then
    expect(refusedUnbound).toContain("refused")
    expect(approved).toContain("Completion override recorded")
    expect(refusedStale).toContain("blockers changed or cleared")
    expect(notifications).toEqual([
      { message: refusedUnbound, level: "warning" },
      { message: approved, level: "info" },
      { message: refusedStale, level: "warning" },
    ])
  })

  test("#given atomic disabled in config #when standalone omo-atomic extension loads #then it exits without registering hooks or tools", async () => {
    // given
    const dir = mkdtempSync(join(tmpdir(), "omo-atomic-standalone-off-"))
    const pi = new FakeExtensionAPI()
    pi.cwd = dir
    try {
      // when
      await registerStandaloneAtomicExtension(pi)

      // then
      expect(pi.tools).toHaveLength(0)
      expect(pi.commands).toHaveLength(0)
      expect(pi.handlers).toHaveLength(0)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
