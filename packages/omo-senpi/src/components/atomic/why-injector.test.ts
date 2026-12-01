import { describe, expect, test } from "bun:test"
import { FakeExtensionAPI } from "../../../test-support/fake-extension-api"
import { registerSenpiWhyInjector } from "./why-injector"

const CWD = "/repo"
type WhyChange = Awaited<ReturnType<Parameters<typeof registerSenpiWhyInjector>[1]["client"]["change"]>>
const sampleChange: WhyChange = {
  hash: "A".repeat(52),
  message: "Scope teardown to the closing session",
  timestamp: "2026-11-29T00:00:00Z",
  authors: [{ name: "QA" }],
  dependencies: [],
  hunks: [],
  has_provenance: false,
}

const sessionCtx = (id: string, cwd = CWD) => ({
  cwd,
  agentDir: "/agent",
  sessionManager: { getSessionId: () => id, getEntries: () => [], getBranch: () => [] },
})

function setupWhyInjector() {
  const pi = new FakeExtensionAPI()
  registerSenpiWhyInjector(pi, {
    cwd: CWD,
    repository: CWD,
    timeoutMs: 1000,
    vaultBudget: 0,
    warn: () => {},
    client: {
      blame: async () => [
        {
          hash: sampleChange.hash,
          author: "QA",
          date: "2026-11-29",
          line: 1,
          reportedLine: 1,
          text: "fixture",
        },
      ],
      change: async () => sampleChange,
      provenanceTrace: async () => {
        throw new Error("Expected no graph for this change")
      },
      intentShow: async () => {
        throw new Error("Expected no linked intent for this change")
      },
      queryEntities: async () => [],
      queryNeighbors: async () => ({ nodes: [], edges: [] }),
      vaultContext: async () => {
        throw new Error("Expected vault context to remain off")
      },
    },
  })
  return pi
}

describe("Atomic why injector multi-session teardown", () => {
  test("#given two sessions with pending why cards #when session A closes without quitting #then session B still receives its why card", async () => {
    // given
    const pi = setupWhyInjector()
    await pi.dispatch(
      "tool_call",
      { toolName: "edit", toolCallId: "tc-a", input: { path: "src/a.ts" } },
      sessionCtx("sess-a"),
    )
    await pi.dispatch(
      "tool_call",
      { toolName: "edit", toolCallId: "tc-b", input: { path: "src/b.ts" } },
      sessionCtx("sess-b"),
    )

    // when
    await pi.dispatch(
      "session_shutdown",
      { type: "session_shutdown", reason: "quit", closed: true },
      sessionCtx("sess-a"),
    )
    const resA = await pi.dispatch(
      "tool_result",
      { toolCallId: "tc-a", content: [{ type: "text", text: "ok-a" }] },
      sessionCtx("sess-a"),
    )
    const resB = await pi.dispatch(
      "tool_result",
      { toolCallId: "tc-b", content: [{ type: "text", text: "ok-b" }] },
      sessionCtx("sess-b"),
    )

    // then
    expect(resA.every((entry) => entry === undefined)).toBe(true)
    const injectedB = resB.find(
      (entry): entry is { content: Array<{ type: string; text: string }> } =>
        typeof entry === "object" && entry !== null && "content" in entry,
    )
    expect(injectedB).toBeDefined()
    expect(injectedB?.content[0]?.text).toContain(sampleChange.hash.slice(0, 8))
    expect(injectedB?.content[1]?.text).toBe("ok-b")
  })

  test("#given a pending why card #when the host process quits #then all pending cards clear", async () => {
    // given
    const pi = setupWhyInjector()
    await pi.dispatch(
      "tool_call",
      { toolName: "edit", toolCallId: "tc-q", input: { path: "src/q.ts" } },
      sessionCtx("sess-q"),
    )

    // when
    await pi.dispatch("session_shutdown", { type: "session_shutdown", reason: "quit" }, sessionCtx("sess-q"))
    const res = await pi.dispatch(
      "tool_result",
      { toolCallId: "tc-q", content: [{ type: "text", text: "ok-q" }] },
      sessionCtx("sess-q"),
    )

    // then
    expect(res.every((entry) => entry === undefined)).toBe(true)
  })

  test("#given a file read before an edit #when the edit runs #then the warmed why card is reused without a second blame call", async () => {
    // given
    const pi = new FakeExtensionAPI()
    let blameCalls = 0
    registerSenpiWhyInjector(pi, {
      cwd: CWD,
      repository: CWD,
      timeoutMs: 1000,
      vaultBudget: 0,
      warn: () => {},
      client: {
        blame: async () => {
          blameCalls += 1
          return [
            {
              hash: sampleChange.hash,
              author: "QA",
              date: "2026-11-29",
              line: 1,
              reportedLine: 1,
              text: "fixture",
            },
          ]
        },
        change: async () => sampleChange,
        provenanceTrace: async () => {
          throw new Error("Expected no graph for this change")
        },
        intentShow: async () => {
          throw new Error("Expected no linked intent for this change")
        },
        queryEntities: async () => [],
        queryNeighbors: async () => ({ nodes: [], edges: [] }),
        vaultContext: async () => {
          throw new Error("Expected vault context to remain off")
        },
      },
    })

    // when
    await pi.dispatch(
      "tool_call",
      { toolName: "read", toolCallId: "tc-read", input: { path: "src/warm.ts" } },
      sessionCtx("sess-warm"),
    )
    const readRes = await pi.dispatch(
      "tool_result",
      { toolCallId: "tc-read", content: [{ type: "text", text: "contents" }] },
      sessionCtx("sess-warm"),
    )
    await pi.dispatch(
      "tool_call",
      { toolName: "edit", toolCallId: "tc-edit", input: { path: "src/warm.ts" } },
      sessionCtx("sess-warm"),
    )
    const editRes = await pi.dispatch(
      "tool_result",
      { toolCallId: "tc-edit", content: [{ type: "text", text: "ok-edit" }] },
      sessionCtx("sess-warm"),
    )

    // then
    expect(blameCalls).toBe(1)
    expect(readRes.every((entry) => entry === undefined)).toBe(true)
    const injected = editRes.find(
      (entry): entry is { content: Array<{ type: string; text: string }> } =>
        typeof entry === "object" && entry !== null && "content" in entry,
    )
    expect(injected?.content[0]?.text).toContain(sampleChange.hash.slice(0, 8))
    expect(injected?.content[1]?.text).toBe("ok-edit")
  })
})
