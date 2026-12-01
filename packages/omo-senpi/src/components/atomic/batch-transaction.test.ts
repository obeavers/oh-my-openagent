import { expect, test } from "bun:test"
import type { createAtomicOperations } from "@oh-my-opencode/atomic-core"
import { FakeExtensionAPI } from "../../../test-support/fake-extension-api"
import { unsafeTestValue } from "../../../../../test-support/unsafe-test-value"
import { registerSenpiBatchTransactions } from "./batch-transaction"

type Operations = ReturnType<typeof createAtomicOperations>

function setup(bound = true) {
  const begun: unknown[][] = []
  const settled: unknown[][] = []
  const operations = unsafeTestValue<Operations>({
    batch: {
      begin: async (_call: unknown, id: string, kind: string) => {
        begun.push([id, kind])
      },
      settle: async (_call: unknown, id: string, outcome: "applied" | "failed") => {
        settled.push([id, outcome])
        return outcome === "applied"
          ? { kind: "applied", tool: "lsp_rename", paths: ["a.ts", "b.ts"] }
          : { kind: "restored", tool: "lsp_rename", restored: ["a.ts"], leftover: [] }
      },
    },
  })
  const pi = new FakeExtensionAPI()
  registerSenpiBatchTransactions(pi, {
    cwd: "/repo",
    logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
    operations: () => (bound ? operations : undefined),
  })
  const run = async (toolName: string, input: unknown, isError: boolean) => {
    await pi.dispatch("tool_call", { toolName, toolCallId: "call-1", input }, {})
    const content = [{ type: "text", text: "tool output" }]
    return pi.dispatch("tool_result", { toolCallId: "call-1", content, isError }, {})
  }
  return { begun, settled, run }
}

test.each([
  [false, "applied"],
  [true, "failed"],
] as const)(
  "#given an lsp_rename whose result has isError=%s #when it finishes #then the marker settles as %s and a note joins the result",
  async (isError, outcome) => {
    // given
    const { begun, settled, run } = setup()

    // when
    const results = await run("lsp_rename", { filePath: "a.ts", line: 1, character: 0, newName: "next" }, isError)

    // then
    expect(begun).toEqual([["call-1", "lsp_rename"]])
    expect(settled).toEqual([["call-1", outcome]])
    const replaced = results.find((result) => result !== undefined)
    expect(replaced).toMatchObject({ content: [{ type: "text", text: "tool output" }, { type: "text" }] })
  },
)

test.each([
  ["a tool that is not a batch rewrite", true, "edit", { path: "a.ts" }],
  ["a session outside this checkout", false, "lsp_rename", {}],
] as const)(
  "#given %s #when it runs #then no marker is taken and the result is untouched",
  async (_name, bound, tool, input) => {
    // given
    const { begun, settled, run } = setup(bound)

    // when
    const results = await run(tool, input, false)

    // then
    expect(begun).toEqual([])
    expect(settled).toEqual([])
    expect(results.every((result) => result === undefined)).toBe(true)
  },
)

test("#given two sessions with open batch markers #when session A closes without quitting #then session B still settles while process quit clears all", async () => {
  // given
  const settled: unknown[][] = []
  const operations = unsafeTestValue<Operations>({
    batch: {
      begin: async () => {},
      settle: async (_call: unknown, id: string, outcome: "applied" | "failed") => {
        settled.push([id, outcome])
        return { kind: "applied", tool: "lsp_rename", paths: ["a.ts"] }
      },
    },
  })
  const pi = new FakeExtensionAPI()
  registerSenpiBatchTransactions(pi, {
    cwd: "/repo",
    logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
    operations: () => operations,
  })
  const makeCtx = (id: string) => ({
    cwd: "/repo",
    agentDir: "/agent",
    sessionManager: { getSessionId: () => id, getEntries: () => [], getBranch: () => [] },
  })
  const input = { filePath: "a.ts", line: 1, character: 0, newName: "next" }
  await pi.dispatch("tool_call", { toolName: "lsp_rename", toolCallId: "call-a", input }, makeCtx("sess-a"))
  await pi.dispatch("tool_call", { toolName: "lsp_rename", toolCallId: "call-b", input }, makeCtx("sess-b"))

  // when: session A shuts down non-quitting
  await pi.dispatch("session_shutdown", { type: "session_shutdown", reason: "quit", closed: true }, makeCtx("sess-a"))
  const resA = await pi.dispatch(
    "tool_result",
    { toolCallId: "call-a", content: [], isError: false },
    makeCtx("sess-a"),
  )
  const resB = await pi.dispatch(
    "tool_result",
    { toolCallId: "call-b", content: [], isError: false },
    makeCtx("sess-b"),
  )

  // then: session A's open marker was cleared, session B's still settled
  expect(resA.every((r) => r === undefined)).toBe(true)
  expect(resB.some((r) => r !== undefined)).toBe(true)
  expect(settled).toEqual([["call-b", "applied"]])

  // when: a new marker opens and the process quits
  await pi.dispatch("tool_call", { toolName: "lsp_rename", toolCallId: "call-c", input }, makeCtx("sess-b"))
  await pi.dispatch("session_shutdown", { type: "session_shutdown", reason: "quit" }, makeCtx("sess-b"))
  const resC = await pi.dispatch(
    "tool_result",
    { toolCallId: "call-c", content: [], isError: false },
    makeCtx("sess-b"),
  )

  // then: process quit clears all open markers
  expect(resC.every((r) => r === undefined)).toBe(true)
})
