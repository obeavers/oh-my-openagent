import { expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { createAtomicEditedFiles } from "./edited-files"

const repository = "/repo"

test("keeps the most recent unique repository-relative edits, newest first and bounded", () => {
  // given
  const edited = createAtomicEditedFiles(3)
  // when
  edited.note({ repository, cwd: "/repo", tool: "write", input: { filePath: "/repo/a.ts" } })
  edited.note({ repository, cwd: "/repo/src", tool: "edit", input: { file_path: "b.ts" } })
  edited.note({ repository, cwd: "/repo", tool: "Edit", input: { path: "c.ts" } })
  edited.note({ repository, cwd: "/repo", tool: "write", input: { filePath: "a.ts" } })
  edited.note({ repository, cwd: "/repo", tool: "write", input: { filePath: "d.ts" } })
  // then
  expect(edited.list()).toEqual(["d.ts", "a.ts", "c.ts"])
  expect(edited.list()).not.toContain("src/b.ts")
})

test("continues a persisted list so a new edit moves ahead of earlier ones", () => {
  // given
  const edited = createAtomicEditedFiles(2, ["a.ts", "b.ts", "c.ts"])
  // when
  edited.note({ repository, cwd: "/repo", tool: "write", input: { filePath: "b.ts" } })
  // then
  expect(edited.list()).toEqual(["b.ts", "a.ts"])
})

test("reads every file named by an apply_patch envelope", () => {
  // given
  const edited = createAtomicEditedFiles()
  const patch =
    "*** Begin Patch\n*** Update File: src/one.ts\n@@\n*** Add File: two.md\n*** Update File: old.ts\n*** Move to: new.ts\n*** End Patch"
  // when
  edited.note({ repository, cwd: "/repo", tool: "apply_patch", input: { input: patch } })
  // then
  expect(edited.list()).toEqual(["src/one.ts", "two.md", "old.ts", "new.ts"])
})

test("relates a symlinked session directory to the canonical repository root", () => {
  // given
  const root = mkdtempSync(join(tmpdir(), "atomic-edited-"))
  try {
    const repository = join(root, "repo")
    mkdirSync(join(repository, "src"), { recursive: true })
    writeFileSync(join(repository, "src", "a.ts"), "")
    const alias = join(root, "alias")
    symlinkSync(repository, alias)
    const edited = createAtomicEditedFiles()
    // when
    edited.note({ repository, cwd: alias, tool: "write", input: { filePath: join(alias, "src", "a.ts") } })
    // then
    expect(edited.list()).toEqual(["src/a.ts"])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("ignores reads, paths outside the repository and malformed input", () => {
  // given
  const edited = createAtomicEditedFiles()
  // when
  edited.note({ repository, cwd: "/repo", tool: "read", input: { filePath: "a.ts" } })
  edited.note({ repository, cwd: "/repo", tool: "write", input: { filePath: "/etc/passwd" } })
  edited.note({ repository, cwd: "/repo", tool: "write", input: { filePath: "../sibling/x.ts" } })
  edited.note({ repository, cwd: "/repo", tool: "write", input: { filePath: "bad\0.ts" } })
  edited.note({ repository, cwd: "/repo", tool: "write", input: { filePath: "/repo" } })
  edited.note({ repository, cwd: "/repo", tool: "write", input: "a.ts" })
  // then
  expect(edited.list()).toEqual([])
})
