import { expect, test } from "bun:test"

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

test("reads every file named by an apply_patch envelope", () => {
  // given
  const edited = createAtomicEditedFiles()
  const patch = "*** Begin Patch\n*** Update File: src/one.ts\n@@\n*** Add File: two.md\n*** Update File: old.ts\n*** Move to: new.ts\n*** End Patch"
  // when
  edited.note({ repository, cwd: "/repo", tool: "apply_patch", input: { input: patch } })
  // then
  expect(edited.list()).toEqual(["src/one.ts", "two.md", "old.ts", "new.ts"])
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
