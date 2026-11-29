import { afterEach, expect, test } from "bun:test"
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"
import { AtomicError } from "../../../../../atomic-core/src/index"
import { startManagedCodex } from "./managed-codex"

const originalPath = process.env["PATH"]
const roots: string[] = []

afterEach(() => {
  process.env["PATH"] = originalPath
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

test("#given an app-server that rejects initialize #when the managed member starts #then the JSON-RPC code and message surface", async () => {
  // given
  const root = mkdtempSync(join(tmpdir(), "omo-managed-codex-"))
  roots.push(root)
  writeFileSync(
    join(root, "codex"),
    `#!${process.execPath}
const { createInterface } = require("node:readline")
createInterface({ input: process.stdin }).on("line", (line) => {
  const { id } = JSON.parse(line)
  if (id !== undefined) process.stdout.write(JSON.stringify({ id, error: { code: -32602, message: "fixture refused initialize" } }) + "\\n")
})
`,
  )
  chmodSync(join(root, "codex"), 0o755)
  process.env["PATH"] = `${root}${delimiter}${originalPath ?? ""}`
  const codex = startManagedCodex({ cwd: root, nonce: "fixture", bundle: join(root, "cli.js") })

  // when
  const failure = await codex.initialize().then(
    () => undefined,
    (error: unknown) => error,
  )
  await codex.close()

  // then
  expect(failure).toBeInstanceOf(AtomicError)
  expect(failure instanceof AtomicError && failure.message).toContain("-32602")
  expect(failure instanceof AtomicError && failure.message).toContain("fixture refused initialize")
})
