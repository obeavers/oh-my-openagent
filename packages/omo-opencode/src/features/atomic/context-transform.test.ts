import { expect, test } from "bun:test"
import { AtomicError, createAtomicContextService } from "@oh-my-opencode/atomic-core"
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

function setup(needsReindex = false, failures: Error[] = []) {
  const settings = OmoAtomicSettingsSchema.parse({ enabled: true })
  const requests: { readonly files?: readonly string[] }[] = []
  const stop = new Error("Probe ran for ineligible context")
  const context = createAtomicContextService({
    policy: settings.context,
    warn: () => undefined,
    client: {
      intentShow: async () => {
        throw stop
      },
      queryEntities: async () => [],
      queryCallers: async () => {
        throw stop
      },
      vaultCandidates: async (request) => {
        requests.push(request)
        return [
          {
            kind: "decision",
            memory_id: "MEMO::test::1",
            path: "memory/test.md",
            revision_hash: "revision",
            score: 1,
          },
        ]
      },
    },
  })
  const transform = createAtomicContextTransform(
    {
      settings,
      context,
      scope: async (cwd) => {
        const failure = failures.shift()
        if (failure !== undefined) throw failure
        return { cwd, repository: cwd, view: "dev", needsReindex, clean: true }
      },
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

function atomicText(output: Body) {
  return output.messages
    .flatMap(({ parts }) => parts)
    .flatMap((part) => (part.type === "text" && part.id.startsWith("prt_synthetic_atomic") ? [part.text] : []))
}

test("#given a stale index #when OpenCode transforms a prompt #then the reference is injected with the stale marker", async () => {
  const { transform, requests } = setup(true)
  const output = { messages: [message("msg_real", false)] }

  await transform({}, output)

  expect(requests).toHaveLength(1)
  const [text] = atomicText(output)
  expect(text).toContain('<atomic-vault-reference stale="true">')
  expect(text).toContain("stale: true")
})

test("#given a fresh index #when OpenCode transforms a prompt #then the reference carries no stale marker", async () => {
  const { transform } = setup(false)
  const output = { messages: [message("msg_real", false)] }

  await transform({}, output)

  const [text] = atomicText(output)
  expect(text).toContain("<atomic-vault-reference>")
  expect(text).not.toContain("stale")
})

test("#given one transient Atomic failure #when OpenCode transforms the same prompt again #then the fetch retries and injects", async () => {
  // given
  const transient = new AtomicError("broker_unavailable", { operation: "scope", sideEffectsPossible: false })
  const { transform, requests } = setup(false, [transient])
  const output = { messages: [message("msg_real", false)] }

  // when
  await transform({}, output)
  await transform({}, output)

  // then
  expect(requests).toHaveLength(1)
  expect(atomicText(output)).toHaveLength(1)
})

test("#given an unexpected non-Atomic error #when OpenCode transforms a prompt #then the transform chain continues", async () => {
  // given
  const { transform, requests } = setup(false, [new TypeError("unexpected")])
  const output = { messages: [message("msg_real", false)] }

  // when
  const result = transform({}, output)

  // then
  await expect(result).resolves.toBeUndefined()
  expect(requests).toHaveLength(0)
  expect(output.messages.flatMap(({ parts }) => parts.map(({ id }) => id))).toEqual(["prt_msg_real"])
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

test("#given a multi-step turn with fresh output.messages #when OpenCode transforms the same user message again #then cached Atomic context is re-injected once without re-fetching", async () => {
  // given
  const { transform, requests } = setup()
  const stepOne = { messages: [message("msg_real", false)] }
  const stepTwo = { messages: [message("msg_real", false)] }

  // when
  await transform({}, stepOne)
  await transform({}, stepTwo)
  await transform({}, stepTwo)

  // then
  expect(requests).toHaveLength(1)
  expect(stepOne.messages.flatMap(({ parts }) => parts.map(({ id }) => id))).toEqual([
    "prt_synthetic_atomic_ses_context",
    "prt_msg_real",
  ])
  expect(stepTwo.messages.flatMap(({ parts }) => parts.map(({ id }) => id))).toEqual([
    "prt_synthetic_atomic_ses_context",
    "prt_msg_real",
  ])
  expect(atomicText(stepTwo)).toEqual(atomicText(stepOne))
})
