import { expect, test } from "bun:test"
import { createAtomicContextService } from "@oh-my-opencode/atomic-core"
import { OmoAtomicSettingsSchema } from "@oh-my-opencode/omo-config-core"
import type { Hooks } from "@opencode-ai/plugin"
import { createAtomicContextTransform } from "./context-transform"

type Body = Parameters<NonNullable<Hooks["experimental.chat.messages.transform"]>>[1]

function message(id: string, synthetic: boolean): Body["messages"][number] {
  const sessionID = "ses_context"
  return {
    info: {
      id,
      sessionID,
      role: "user",
      time: { created: 1 },
      agent: "build",
      model: { modelID: "fake", providerID: "fake" },
    },
    parts: [{ id: `prt_${id}`, type: "text", sessionID, messageID: id, synthetic, text: "read the vault" }],
  }
}

function setup() {
  const settings = OmoAtomicSettingsSchema.parse({ enabled: true })
  const requests: { readonly files?: readonly string[] }[] = []
  const stop = new Error("Probe ran for ineligible context")
  const context = createAtomicContextService({
    policy: settings.context,
    warn: () => undefined,
    client: {
      vaultContext: async (request) => {
        requests.push(request)
        return {
          schema_version: 1,
          context_markdown: "sentinel",
          memories: [
            {
              content_hash: "hash",
              kind: "decision",
              memory_id: "MEMO::test::1",
              name: "test",
              path: "memory/test.md",
              preview: "sentinel",
              recorded: false,
              revision_hash: "revision",
              score: 1,
              status: "active",
              truncated: false,
              updated_at: "2026-11-28",
              why_matched: "query",
            },
          ],
          retrieval: { budget_chars: 8000, files: [], intent: null, limit: 5, query: [], ranker_version: "test" },
        }
      },
    },
  })
  const transform = createAtomicContextTransform(
    {
      settings,
      context,
      scope: async (cwd) => ({ cwd, repository: cwd, view: "dev", needsReindex: false }),
      sessionOperations: async () => ({
        assignedIntent: () => undefined,
        execute: async () => {
          throw stop
        },
      }),
    },
    { directoryFor: async () => "/synthetic", filesFor: () => ["src/edited.ts"] },
  )
  return { transform: transform.transform, requests }
}

test("#given a real prompt #when OpenCode transforms it twice #then the model receives one Atomic part", async () => {
  const { transform, requests } = setup()
  const output = { messages: [message("msg_real", false)] }

  await transform({}, output)
  await transform({}, output)

  expect(output.messages.flatMap(({ parts }) => parts.map(({ id }) => id))).toEqual([
    "prt_synthetic_atomic_ses_context",
    "prt_msg_real",
  ])
  expect(requests.map(({ files }) => files)).toEqual([["src/edited.ts"]])
})

test("#given a synthetic latest prompt #when OpenCode transforms the history #then Atomic does not retrieve", async () => {
  const { transform, requests } = setup()
  const output = { messages: [message("msg_real", false), message("msg_internal", true)] }

  await transform({}, output)

  expect(requests).toHaveLength(0)
  expect(output.messages.flatMap(({ parts }) => parts.map(({ id }) => id))).toEqual([
    "prt_msg_real",
    "prt_msg_internal",
  ])
})
