import { afterEach, describe, expect, test } from "bun:test"
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { createReplaySpawn, exited } from "./__fixtures__/replay-spawn"
import { createAtomicClient } from "./client"
import { createAtomicContextService } from "./context"
import { atomicBatchRewriteKind } from "./op-transaction"
import { createAtomicOperations } from "./operations"

const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

type Entry = { readonly path: string; readonly status: "modified" | "untracked" }

async function checkout(files: Readonly<Record<string, string>>) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "atomic-batch-")))
  roots.push(root)
  const write = (name: string, text: string) => writeFile(join(root, name), text)
  await Promise.all(Object.entries(files).map(([name, text]) => write(name, text)))
  const state = { dirty: [] as Entry[], head: "HEADAAAA" }
  const replay = createReplaySpawn(({ args }) => {
    if (args[0] === "status") {
      return exited(
        JSON.stringify({
          schema_version: 1,
          repository_root: root,
          view: "dev",
          state: "S",
          clean: state.dirty.length === 0,
          needs_reindex: false,
          stale_index_count: 0,
          entries: state.dirty.map((entry) => ({
            ...entry,
            code: entry.status === "untracked" ? "?" : "M",
            details: null,
          })),
        }),
      )
    }
    if (args[0] === "op" && args[1] === "log") {
      return exited(
        JSON.stringify({
          scope: { kind: "working_copy", id: "wc" },
          head_state: { state: "single", head: state.head },
          entries: [],
        }),
      )
    }
    if (args[0] === "restore") return exited("Restoring working copy...\n")
    return exited("", 4, "unexpected command")
  })
  const client = createAtomicClient({
    executable: "atomic",
    environment: {},
    version: { major: 0, minor: 22, patch: 1, text: "0.22.1" },
    spawn: replay.spawn,
  })
  const context = createAtomicContextService({
    client,
    policy: { enabled: false, limit: 5, budget_chars: 8000, timeout_ms: 1000, cache_ttl_ms: 0 },
    warn: () => {},
  })
  const operations = createAtomicOperations({ client, context, sessionId: "session" })
  return {
    state,
    write,
    read: (name: string) => readFile(join(root, name), "utf8"),
    batch: operations.batch,
    call: { cwd: root },
    undo: () =>
      operations.execute({
        tool: "atomic_op",
        input: { operation: "undo" },
        scope: { cwd: root, repository: root, view: "dev", needsReindex: false },
      }),
    restores: () => replay.requests.filter(({ args }) => args[0] === "restore").map(({ args }) => args),
    journalMutations: () => replay.requests.filter(({ args }) => args[1] === "undo"),
  }
}

describe("batch rewrite transactions", () => {
  test("#given an edit made before the batch #when the batch fails #then its files are restored and the earlier edit keeps its bytes", async () => {
    // given
    const repo = await checkout({ "a.ts": "old a", "b.ts": "old b", "d.ts": "edited before the batch" })
    repo.state.dirty = [{ path: "d.ts", status: "modified" }]
    await repo.batch.begin(repo.call, "call-1", "ast_grep")
    await repo.write("a.ts", "half rewritten")
    await repo.write("d.ts", "clobbered by the batch")
    repo.state.dirty = [
      { path: "a.ts", status: "modified" },
      { path: "d.ts", status: "modified" },
    ]

    // when
    const settled = await repo.batch.settle(repo.call, "call-1", "failed")

    // then
    expect(settled).toEqual({ kind: "restored", tool: "ast_grep", restored: ["a.ts", "d.ts"], leftover: [] })
    expect(repo.restores()).toEqual([["restore", "--", "a.ts"]])
    expect(await repo.read("d.ts")).toBe("edited before the batch")
  })

  test("#given an applied batch that is not recorded yet #when the session undoes #then one call reverts every batch file and leaves the journal alone", async () => {
    // given
    const repo = await checkout({ "a.ts": "old", "b.ts": "old", "c.ts": "old" })
    await repo.batch.begin(repo.call, "call-1", "lsp_rename")
    for (const name of ["a.ts", "b.ts", "c.ts"]) await repo.write(name, "renamed")
    repo.state.dirty = ["a.ts", "b.ts", "c.ts"].map((path) => ({ path, status: "modified" }))
    const applied = await repo.batch.settle(repo.call, "call-1", "applied")

    // when
    const undone = await repo.undo()

    // then
    expect(applied).toEqual({ kind: "applied", tool: "lsp_rename", paths: ["a.ts", "b.ts", "c.ts"] })
    expect(undone).toMatchObject({ kind: "undone", source: "pending_batch", restored: ["a.ts", "b.ts", "c.ts"] })
    expect(repo.restores()).toEqual([["restore", "--", "a.ts", "b.ts", "c.ts"]])
    expect(repo.journalMutations()).toHaveLength(0)
  })

  test("#given two unrecorded batches #when the session undoes twice #then each undo reverts one batch, latest first", async () => {
    // given
    const repo = await checkout({ "a.ts": "old a", "b.ts": "old b" })
    await repo.batch.begin(repo.call, "call-1", "lsp_rename")
    await repo.write("a.ts", "renamed a")
    repo.state.dirty = [{ path: "a.ts", status: "modified" }]
    await repo.batch.settle(repo.call, "call-1", "applied")
    await repo.batch.begin(repo.call, "call-2", "ast_grep")
    await repo.write("b.ts", "rewritten b")
    repo.state.dirty = [
      { path: "a.ts", status: "modified" },
      { path: "b.ts", status: "modified" },
    ]
    await repo.batch.settle(repo.call, "call-2", "applied")

    // when
    const latest = await repo.undo()
    const earlier = await repo.undo()

    // then
    expect(latest).toMatchObject({ kind: "undone", source: "pending_batch", tool: "ast_grep", restored: ["b.ts"] })
    expect(earlier).toMatchObject({ kind: "undone", source: "pending_batch", tool: "lsp_rename", restored: ["a.ts"] })
    expect(repo.restores()).toEqual([
      ["restore", "--", "b.ts"],
      ["restore", "--", "a.ts"],
    ])
  })

  test("#given a batch file edited after the batch #when the session undoes #then it refuses and names the file", async () => {
    // given
    const repo = await checkout({ "a.ts": "old" })
    await repo.batch.begin(repo.call, "call-1", "ast_grep")
    await repo.write("a.ts", "rewritten")
    repo.state.dirty = [{ path: "a.ts", status: "modified" }]
    await repo.batch.settle(repo.call, "call-1", "applied")
    await repo.write("a.ts", "rewritten, then edited by hand")

    // when
    const undone = await repo.undo()

    // then
    expect(undone).toMatchObject({ kind: "refused", reason: "batch_modified", paths: ["a.ts"] })
    expect(repo.restores()).toHaveLength(0)
  })

  test("#given a file the batch created #when the batch fails #then the file is reported and not deleted", async () => {
    // given
    const repo = await checkout({ "a.ts": "old" })
    await repo.batch.begin(repo.call, "call-1", "ast_grep")
    await repo.write("new.ts", "created by the batch")
    repo.state.dirty = [{ path: "new.ts", status: "untracked" }]

    // when
    const settled = await repo.batch.settle(repo.call, "call-1", "failed")

    // then
    expect(settled).toMatchObject({ kind: "restored", restored: [], leftover: ["new.ts"] })
    expect(await repo.read("new.ts")).toBe("created by the batch")
  })

  test("#given the turn was recorded after the batch #when the session undoes #then the stale marker yields to the journal", async () => {
    // given
    const repo = await checkout({ "a.ts": "old" })
    await repo.batch.begin(repo.call, "call-1", "ast_grep")
    await repo.write("a.ts", "rewritten")
    repo.state.dirty = [{ path: "a.ts", status: "modified" }]
    await repo.batch.settle(repo.call, "call-1", "applied")
    repo.state.dirty = []
    repo.state.head = "HEADBBBB"

    // when
    const undone = await repo.undo()

    // then
    expect(undone).not.toMatchObject({ source: "pending_batch" })
    expect(repo.restores()).toHaveLength(0)
    expect(await repo.read("a.ts")).toBe("rewritten")
  })
})

test.each([
  ["lsp_rename", {}, "lsp_rename"],
  ["lsp_lsp_rename", {}, "lsp_rename"],
  ["mcp__lsp__rename", {}, "lsp_rename"],
  ["lsp_prepare_rename", {}, undefined],
  ["_ast_grep_rewrite", { apply: true }, "ast_grep"],
  ["ast_grep_scan", { apply: true }, "ast_grep"],
  ["_ast_grep_rewrite", { apply: false }, undefined],
  ["_ast_grep_search", { apply: true }, undefined],
  ["bash", { command: "sg run -p 'oldName($A)' -r 'newName($A)' -U src" }, "ast_grep"],
  ["bash", { command: "cd src && ast-grep scan -r rule.yml --update-all" }, "ast_grep"],
  ["shell", { command: ["sg", "run", "-p", "x", "-r", "y", "-U"] }, "ast_grep"],
  ["bash", { command: "sg run -p 'oldName($A)' --json" }, undefined],
  ["bash", { command: "echo sg && ls -U" }, undefined],
  ["edit", { filePath: "a.ts" }, undefined],
] as const)("classifies %s %j as batch rewrite %s", (tool, input, kind) => {
  expect(atomicBatchRewriteKind(tool, input)).toBe(kind)
})
