import { describe, expect, test } from "bun:test"

import { createSyncSession } from "./sync-session-creator"

describe("createSyncSession", () => {
  test("creates child session with question permission denied", async () => {
    // given
    const createCalls: Array<Record<string, unknown>> = []
    const client = {
      session: {
        get: async () => ({ data: { directory: "/parent" } }),
        create: async (input: Record<string, unknown>) => {
          createCalls.push(input)
          return { data: { id: "ses_child" } }
        },
      },
    }

    // when
    const result = await createSyncSession(client as never, {
      parentSessionID: "ses_parent",
      agentToUse: "explore",
      description: "test task",
      defaultDirectory: "/fallback",
    })

    // then
    expect(result).toEqual({ ok: true, sessionID: "ses_child", parentDirectory: "/parent" })
    expect(createCalls).toHaveLength(1)
    expect(createCalls[0]?.body).toEqual({
      parentID: "ses_parent",
      title: "test task (@explore subagent)",
      permission: [{ permission: "question", action: "deny", pattern: "*" }],
    })
  })

  test("prefixes the category in the child session title", async () => {
    // given
    const createCalls: Array<Record<string, unknown>> = []
    const client = {
      session: {
        get: async () => ({ data: { directory: "/parent" } }),
        create: async (input: Record<string, unknown>) => {
          createCalls.push(input)
          return { data: { id: "ses_child" } }
        },
      },
    }
    const input = {
      parentSessionID: "ses_parent",
      agentToUse: "explore",
      description: "test task",
      defaultDirectory: "/fallback",
      category: "quick",
    }

    // when
    await createSyncSession(client as never, input)

    // then
    const body = createCalls[0]?.body as Record<string, unknown> | undefined
    expect(body?.title).toBe("[quick] test task (@explore subagent)")
  })

  test.each([
    ["returns an error", async () => ({ error: "boom" })],
    [
      "throws",
      async () => {
        throw new Error("network down")
      },
    ],
  ])(
    "#given an isolated child #when session creation %s #then the prepared workspace is discarded",
    async (_label, create) => {
      // given
      const discarded: string[] = []
      const attached: string[] = []
      const client = { session: { get: async () => ({ data: { directory: "/repo" } }), create } }
      const admit = async () => ({
        kind: "workspace" as const,
        cwd: "/sandbox/child",
        attach: async (sessionId: string) => {
          attached.push(sessionId)
        },
        discard: async () => {
          discarded.push("/sandbox/child")
        },
      })

      // when
      const outcome = await createSyncSession(client as never, {
        parentSessionID: "ses_parent",
        agentToUse: "sisyphus-junior",
        description: "isolated task",
        defaultDirectory: "/repo",
        atomic: { admit: admit as never, prompt: "do it" },
      }).catch((error: unknown) => ({ ok: false as const, error: String(error) }))

      // then
      expect(outcome.ok).toBe(false)
      expect(discarded).toEqual(["/sandbox/child"])
      expect(attached).toEqual([])
    },
  )
})
