import { afterEach, describe, expect, test } from "bun:test"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { AtomicError } from "../../../../../atomic-core/src/index"
import { codexHookErrorLogPath, logCodexHookError } from "./hook-error-log"

const dirs: string[] = []

afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

describe("Codex Atomic hook error log", () => {
  test("#given hook errors with secrets #when logged #then JSONL records are written with secrets redacted", async () => {
    // given
    const root = await mkdtemp(join(tmpdir(), "omo-codex-hook-log-"))
    dirs.push(root)
    const error = new AtomicError("broker_unavailable", {
      operation: "Codex hook",
      sideEffectsPossible: false,
      message: "Authorization: Bearer supersecretvalue123 token=abcdef123456 sk-secretkey999999\nnext-line",
    })

    // when
    await logCodexHookError("session-start", error, { root, now: () => "2026-08-24T00:00:00.000Z" })

    // then
    const raw = await readFile(codexHookErrorLogPath(root), "utf8")
    const entry = JSON.parse(raw.trim())
    expect(entry.ts).toBe("2026-08-24T00:00:00.000Z")
    expect(entry.hook).toBe("session-start")
    expect(entry.code).toBe("broker_unavailable")
    expect(entry.operation).toBe("Codex hook")
    expect(entry.message).not.toContain("supersecretvalue123")
    expect(entry.message).not.toContain("abcdef123456")
    expect(entry.message).not.toContain("sk-secretkey999999")
    expect(entry.message).toContain("[REDACTED]")
    expect(entry.message).not.toContain("\n")
  })

  test("#given a hook error log exceeding maxBytes #when logging another error #then it rotates to .1 backup", async () => {
    // given
    const root = await mkdtemp(join(tmpdir(), "omo-codex-hook-rotate-"))
    dirs.push(root)

    // when
    await logCodexHookError("stop", new Error("first failure message"), { root, maxBytes: 50 })
    await logCodexHookError("stop", new Error("second failure message"), { root, maxBytes: 50 })

    // then
    const backup = await readFile(`${codexHookErrorLogPath(root)}.1`, "utf8")
    const current = await readFile(codexHookErrorLogPath(root), "utf8")
    expect(JSON.parse(backup.trim()).message).toContain("first failure message")
    expect(JSON.parse(current.trim()).message).toContain("second failure message")
  })

  test("#given span_migration_required error #when logged #then recovery guidance for atomic doctor migrate-spans is recorded", async () => {
    // given
    const root = await mkdtemp(join(tmpdir(), "omo-codex-hook-span-"))
    dirs.push(root)
    const error = new AtomicError("span_migration_required", {
      operation: "Codex hook",
      sideEffectsPossible: false,
    })

    // when
    await logCodexHookError("session-start", error, { root, now: () => "2026-08-24T00:00:00.000Z" })

    // then
    const raw = await readFile(codexHookErrorLogPath(root), "utf8")
    const entry = JSON.parse(raw.trim())
    expect(entry.code).toBe("span_migration_required")
    expect(entry.recovery).toContain("atomic doctor migrate-spans")
  })
})
