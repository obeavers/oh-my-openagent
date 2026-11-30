import { mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { afterEach, describe, expect, it } from "bun:test"

import { isProcessAlive, readLockPid, tryAcquireLock } from "./file-lock.ts"

const tempDirectories: string[] = []
const DEAD_PID = 2_000_000_000

afterEach(() => {
  for (const directory of tempDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true })
  }
})

function tempLockPath(): string {
  const dir = mkdtempSync(join(tmpdir(), "lsp-daemon-lock-"))
  tempDirectories.push(dir)
  return join(dir, "nested", "daemon.lock")
}

describe("daemon lock", () => {
  it("#given current process #when isProcessAlive #then true", () => {
    expect(isProcessAlive(process.pid)).toBe(true)
  })

  it("#given a dead pid #when isProcessAlive #then false", () => {
    expect(isProcessAlive(DEAD_PID)).toBe(false)
  })

  it("#given free path #when tryAcquireLock #then writes owner pid and holds lock", () => {
    const lockPath = tempLockPath()
    const handle = tryAcquireLock(lockPath)
    expect(handle).not.toBeNull()
    expect(readLockPid(lockPath)).toBe(process.pid)
    expect(tryAcquireLock(lockPath)).toBeNull()
    handle?.release()
    expect(tryAcquireLock(lockPath)).not.toBeNull()
  })

  it("#given a stale lock owned by a dead pid #when tryAcquireLock #then reaps and acquires", () => {
    const lockPath = tempLockPath()
    const first = tryAcquireLock(lockPath, process.pid)
    first?.release()
    writeFileSync(lockPath, `${DEAD_PID}\n`)
    const handle = tryAcquireLock(lockPath)
    expect(handle).not.toBeNull()
    expect(readLockPid(lockPath)).toBe(process.pid)
    expect(readdirSync(dirname(lockPath))).toEqual(["daemon.lock"])
  })

  it("#given a lock file a peer is still publishing #when another process judges it #then it is not stolen", () => {
    // given
    const lockPath = tempLockPath()
    tryAcquireLock(lockPath)?.release()
    writeFileSync(lockPath, "")
    // when
    const handle = tryAcquireLock(lockPath)
    // then
    expect(handle).toBeNull()
  })

  it("#given an unreadable lock older than the publish grace #when acquiring #then it is reclaimed", () => {
    // given
    const lockPath = tempLockPath()
    tryAcquireLock(lockPath)?.release()
    writeFileSync(lockPath, "")
    const past = new Date(Date.now() - 60_000)
    utimesSync(lockPath, past, past)
    // when
    const handle = tryAcquireLock(lockPath)
    // then
    expect(handle).not.toBeNull()
    expect(readLockPid(lockPath)).toBe(process.pid)
  })

  it("#given a holder whose stale lock was reclaimed #when it releases late #then the new owner's lock survives", () => {
    // given
    const lockPath = tempLockPath()
    const stale = tryAcquireLock(lockPath, DEAD_PID)
    const current = tryAcquireLock(lockPath)
    expect(current).not.toBeNull()
    // when
    stale?.release()
    // then
    expect(readLockPid(lockPath)).toBe(process.pid)
    expect(tryAcquireLock(lockPath)).toBeNull()
  })

  it("#given a stale lock owned by a dead pid #when multiple callers race to reclaim #then exactly one acquires and lock stays intact", async () => {
    // given
    const lockPath = tempLockPath()
    const stale = tryAcquireLock(lockPath, DEAD_PID)
    expect(stale).not.toBeNull()
    // when
    const results = await Promise.all(
      Array.from({ length: 8 }, () => Promise.resolve().then(() => tryAcquireLock(lockPath))),
    )
    const winners = results.filter((handle) => handle !== null)
    // then
    expect(winners).toHaveLength(1)
    expect(readLockPid(lockPath)).toBe(process.pid)
    winners[0]?.release()
    expect(readLockPid(lockPath)).toBeNull()
  })
})
