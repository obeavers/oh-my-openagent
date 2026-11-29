import { afterEach, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { AtomicError } from "../../../../../atomic-core/src/index"
import { OmoAtomicSettingsSchema } from "../../../../../omo-config-core/src/index"
import type { CodexBackendInvocation } from "./runtime-probe"
import { runCodexWhyInjector } from "./why-injector"

const originalCodexHome = process.env["CODEX_HOME"]
const roots: string[] = []

afterEach(() => {
  if (originalCodexHome === undefined) delete process.env["CODEX_HOME"]
  else process.env["CODEX_HOME"] = originalCodexHome
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const policy = {
  settings: OmoAtomicSettingsSchema.parse({ enabled: true, context: { enabled: false } }),
  authorized: true,
  diagnostics: [],
}

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "omo-atomic-why-")))
  roots.push(root)
  process.env["CODEX_HOME"] = join(root, "codex")
  const repository = join(root, "repo")
  mkdirSync(join(repository, "sub"), { recursive: true })
  const blamed: string[] = []
  let failNext = false
  const client = {
    async blame({ path }: { path: string }) {
      blamed.push(path)
      if (failNext) {
        failNext = false
        throw new AtomicError("command_failed", { operation: "atomic blame", sideEffectsPossible: false })
      }
      return [{ line: 1, hash: "fixture-hash", text: "base" }]
    },
    async change({ hash }: { hash: string }) {
      return { hash, message: "fixture change", has_provenance: false }
    },
  }
  const backend = { probe: { kind: "ready", repositoryRoot: repository, client } }
  // The why injector reads only the probe from the backend.
  const invocation = { get: async () => backend, close: async () => undefined } as unknown as CodexBackendInvocation
  return {
    invocation,
    blamed,
    cwd: join(repository, "sub"),
    failOnce: () => {
      failNext = true
    },
  }
}

test("#given a session started in a subdirectory #when it edits a file above that directory #then a why card is delivered", async () => {
  // given
  const { invocation, blamed, cwd } = fixture()

  // when
  const output = await runCodexWhyInjector(
    { session_id: "why-parent", cwd, tool_name: "write", tool_input: { file_path: "../a.ts" } },
    policy,
    invocation,
  )

  // then
  expect(blamed).toEqual(["a.ts"])
  expect(JSON.parse(output).hookSpecificOutput.additionalContext).toContain("fixture change")
})

test("#given a why card fetch that fails #when the same path is edited again #then the card is still delivered once", async () => {
  // given
  const { invocation, blamed, cwd, failOnce } = fixture()
  const hook = { session_id: "why-retry", cwd, tool_name: "write", tool_input: { file_path: "b.ts" } }
  failOnce()
  const first = await runCodexWhyInjector(hook, policy, invocation)

  // when
  const second = await runCodexWhyInjector(hook, policy, invocation)
  const third = await runCodexWhyInjector(hook, policy, invocation)

  // then
  expect(first).toBe("")
  expect(JSON.parse(second).hookSpecificOutput.additionalContext).toContain("fixture change")
  expect(third).toBe("")
  expect(blamed).toEqual(["sub/b.ts", "sub/b.ts"])
})
