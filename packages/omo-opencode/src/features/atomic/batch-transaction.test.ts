import { expect, test } from "bun:test"
import type { AtomicErrorCode } from "@oh-my-opencode/atomic-core"
import { unsafeTestValue } from "../../../../../test-support/unsafe-test-value"
import { createOpenCodeBatchTransactions } from "./batch-transaction"
import type { ActiveAtomicRuntime } from "./runtime"

type Operations = Awaited<ReturnType<ActiveAtomicRuntime["sessionOperations"]>>

function setup(refusal?: AtomicErrorCode) {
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
          ? { kind: "applied", tool: "ast_grep", paths: ["a.ts", "b.ts", "c.ts"] }
          : { kind: "restored", tool: "ast_grep", restored: ["a.ts"], leftover: [] }
      },
    },
  })
  const batches = createOpenCodeBatchTransactions(
    { mutationRefusal: refusal, sessionOperations: async () => operations },
    async () => "/repo",
  )
  return { batches, begun, settled }
}

const rewrite = { tool: "bash", sessionID: "ses_user", callID: "call-1" }
const command = { command: "sg run -p 'oldName($A)' -r 'newName($A)' -U ." }

test.each([
  [0, "applied"],
  [2, "failed"],
] as const)(
  "#given an ast-grep rewrite that exits %i #when the tool finishes #then the marker settles as %s and the model is told",
  async (exit, outcome) => {
    // given
    const { batches, begun, settled } = setup()
    const output = { output: "sg output", metadata: { exit } }

    // when
    await batches.before(rewrite, command)
    await batches.after(rewrite, output)

    // then
    expect(begun).toEqual([["call-1", "ast_grep"]])
    expect(settled).toEqual([["call-1", outcome]])
    expect(output.output.startsWith("sg output")).toBe(true)
    expect(output.output).not.toBe("sg output")
  },
)

test("#given an MCP lsp_rename that reports isError #when the tool returns #then the marker rolls back and the note reaches the model content", async () => {
  // given
  const { batches, begun, settled } = setup()
  const rename = { tool: "lsp_rename", sessionID: "ses_user", callID: "call-3" }
  const result = { content: [{ type: "text", text: "rename failed: symbol not found" }], isError: true }

  // when
  await batches.before(rename, { filePath: "a.ts", line: 1, character: 0, newName: "next" })
  await batches.after(rename, result)

  // then
  expect(begun).toEqual([["call-3", "lsp_rename"]])
  expect(settled).toEqual([["call-3", "failed"]])
  expect(result.content).toHaveLength(2)
  expect(result.content[1]?.type).toBe("text")
})

test("#given an lsp_rename that throws #when its error part arrives #then the marker settles as failed exactly once", async () => {
  // given
  const { batches, begun, settled } = setup()
  const rename = { tool: "lsp_rename", sessionID: "ses_user", callID: "call-2" }
  await batches.before(rename, { filePath: "a.ts", line: 1, character: 0, newName: "next" })

  // when
  await batches.failed("call-2")
  await batches.failed("call-2")

  // then
  expect(begun).toEqual([["call-2", "lsp_rename"]])
  expect(settled).toEqual([["call-2", "failed"]])
})

test.each([
  ["a read-only shell command", undefined, { command: "sg run -p 'oldName($A)' --json" }],
  ["refused mutations", "version_unsupported", command],
] as const)(
  "#given %s #when the tool runs #then no marker is taken and the output is untouched",
  async (_name, refusal, args) => {
    // given
    const { batches, begun, settled } = setup(refusal)
    const output = { output: "plain", metadata: { exit: 0 } }

    // when
    await batches.before(rewrite, args)
    await batches.after(rewrite, output)

    // then
    expect(begun).toEqual([])
    expect(settled).toEqual([])
    expect(output.output).toBe("plain")
  },
)
