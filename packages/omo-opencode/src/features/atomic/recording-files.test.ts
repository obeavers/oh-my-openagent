import { describe, expect, test } from "bun:test"
import type { AtomicClient, AtomicFileSnapshot, AtomicRecordingSession } from "@oh-my-opencode/atomic-core"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { unsafeTestValue } from "../../../../../test-support/unsafe-test-value"
import { createOpenCodeRecordingFiles } from "./recording-files"

function makeSession(cwd: string): AtomicRecordingSession {
  return {
    agent: "opencode",
    sessionId: "ses_test",
    generation: 1,
    cwd,
    repository: cwd,
    checkout: cwd,
    owner: "omo",
    timeoutMs: 1000,
  }
}

describe("createOpenCodeRecordingFiles", () => {
  test("falls back to full tree recording when a non-read-only tool like bash runs", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omo-rec-files-"))
    try {
      const files = createOpenCodeRecordingFiles()
      const session = makeSession(dir)
      const snapshots: AtomicFileSnapshot[] = [
        { dirty: [], files: { "a.txt": "before" }, scope_version: 1, view: "dev" },
        { dirty: ["a.txt"], files: { "a.txt": "after" }, scope_version: 1, view: "dev" },
      ]
      const client = unsafeTestValue<AtomicClient>({
        openCodeFileSnapshot: async () => {
          const next = snapshots.shift()
          if (next === undefined) throw new Error("unexpected extra snapshot read")
          return next
        },
      })

      await files.before(client, session, { id: "c1", tool: "write", args: { filePath: "a.txt" } })
      await files.after(client, session, "c1")
      expect(files.manifest()).toEqual({ "a.txt": "after" })

      await files.before(client, session, { id: "c2", tool: "read", args: { filePath: "a.txt" } })
      expect(files.manifest()).toEqual({ "a.txt": "after" })

      await files.before(client, session, { id: "c3", tool: "bash", args: { command: "rm -f b.txt" } })
      expect(files.manifest()).toBeUndefined()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("falls back to full tree recording when a file is deleted", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omo-rec-files-del-"))
    try {
      const files = createOpenCodeRecordingFiles()
      const session = makeSession(dir)
      const snapshots: AtomicFileSnapshot[] = [
        { dirty: ["a.txt"], files: { "a.txt": "before" }, scope_version: 1, view: "dev" },
        { dirty: [], files: {}, scope_version: 1, view: "dev" },
      ]
      const client = unsafeTestValue<AtomicClient>({
        openCodeFileSnapshot: async () => {
          const next = snapshots.shift()
          if (next === undefined) throw new Error("unexpected extra snapshot read")
          return next
        },
      })

      await files.before(client, session, { id: "c1", tool: "apply_patch", args: "*** Delete File: a.txt\n" })
      await files.after(client, session, "c1")
      expect(files.manifest()).toBeUndefined()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("falls back to full tree recording on transient snapshot error without erasing previously proven paths", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omo-rec-files-err-"))
    try {
      const files = createOpenCodeRecordingFiles()
      const session = makeSession(dir)
      let callCount = 0
      const client = unsafeTestValue<AtomicClient>({
        openCodeFileSnapshot: async () => {
          callCount += 1
          if (callCount === 1) return { dirty: [], files: { "a.txt": "before" }, scope_version: 1, view: "dev" }
          if (callCount === 2) return { dirty: ["a.txt"], files: { "a.txt": "after" }, scope_version: 1, view: "dev" }
          throw new Error("transient snapshot failure")
        },
      })

      await files.before(client, session, { id: "c1", tool: "write", args: { filePath: "a.txt" } })
      await files.after(client, session, "c1")
      expect(files.manifest()).toEqual({ "a.txt": "after" })

      await files.before(client, session, { id: "c2", tool: "write", args: { filePath: "a.txt" } })
      expect(files.manifest()).toBeUndefined()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("flushPending awaits in-flight snapshot reads before reading manifest", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omo-rec-files-flush-"))
    try {
      const files = createOpenCodeRecordingFiles()
      const session = makeSession(dir)
      let releaseAfter!: () => void
      const gate = new Promise<void>((resolve) => {
        releaseAfter = resolve
      })
      let callCount = 0
      const client = unsafeTestValue<AtomicClient>({
        openCodeFileSnapshot: async () => {
          callCount += 1
          if (callCount === 1) return { dirty: [], files: { "a.txt": "before" }, scope_version: 1, view: "dev" }
          await gate
          return { dirty: ["a.txt"], files: { "a.txt": "after" }, scope_version: 1, view: "dev" }
        },
      })

      await files.before(client, session, { id: "c1", tool: "write", args: { filePath: "a.txt" } })
      const afterPromise = files.after(client, session, "c1")
      let flushed = false
      const flushPromise = files.flushPending().then(() => {
        flushed = true
      })
      await Promise.resolve()
      expect(flushed).toBe(false)

      releaseAfter()
      await flushPromise
      await afterPromise
      expect(files.manifest()).toEqual({ "a.txt": "after" })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("#given read-only goal, team, and atomic_op inspection tools #when called during a turn #then explicit file manifest is preserved", async () => {
    // given
    const dir = mkdtempSync(join(tmpdir(), "omo-rec-files-ro-"))
    try {
      const files = createOpenCodeRecordingFiles()
      const session = makeSession(dir)
      const snapshots: AtomicFileSnapshot[] = [
        { dirty: [], files: { "a.txt": "before" }, scope_version: 1, view: "dev" },
        { dirty: ["a.txt"], files: { "a.txt": "after" }, scope_version: 1, view: "dev" },
      ]
      const client = unsafeTestValue<AtomicClient>({
        openCodeFileSnapshot: async () => {
          const next = snapshots.shift()
          if (next === undefined) throw new Error("unexpected extra snapshot read")
          return next
        },
      })

      await files.before(client, session, { id: "c1", tool: "write", args: { filePath: "a.txt" } })
      await files.after(client, session, "c1")

      // when
      await files.before(client, session, { id: "c2", tool: "get_goal", args: {} })
      await files.before(client, session, { id: "c3", tool: "team_status", args: {} })
      await files.before(client, session, { id: "c4", tool: "team_list", args: {} })
      await files.before(client, session, { id: "c5", tool: "team_task_list", args: {} })
      await files.before(client, session, { id: "c6", tool: "team_task_get", args: {} })
      await files.before(client, session, { id: "c7", tool: "atomic_op", args: { operation: "log" } })
      await files.before(client, session, { id: "c8", tool: "atomic_op", args: { operation: "show", op_id: "ABCD" } })

      // then
      expect(files.manifest()).toEqual({ "a.txt": "after" })

      // when mutating atomic_op runs -> falls back to full tree
      await files.before(client, session, { id: "c9", tool: "atomic_op", args: { operation: "undo" } })
      expect(files.manifest()).toBeUndefined()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
