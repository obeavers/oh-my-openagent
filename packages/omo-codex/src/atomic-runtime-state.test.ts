import { afterEach, describe, expect, test } from "bun:test"
import { spawn } from "node:child_process"
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { sessionRoot, withSession } from "../plugin/components/atomic/src/runtime-state"

const previousCodexHome = process.env.CODEX_HOME
const tempDirs: string[] = []

function makeIsolatedHome(): Promise<string> {
  return mkdtemp(join(tmpdir(), "omo-atomic-state-")).then((dir) => {
    tempDirs.push(dir)
    process.env.CODEX_HOME = dir
    return dir
  })
}

async function exitedPid(): Promise<number> {
  const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore" })
  const pid = child.pid
  if (!pid) throw new Error("expected child pid")
  await new Promise<void>((resolve, reject) => {
    child.once("error", reject)
    child.once("close", () => resolve())
  })
  return pid
}

afterEach(async () => {
  if (previousCodexHome === undefined) delete process.env.CODEX_HOME
  else process.env.CODEX_HOME = previousCodexHome
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe("atomic runtime-state withSession lock recovery", () => {
  test("#given lock held by dead PID #when withSession runs #then reclaims lock and cleans up owner.json", async () => {
    await makeIsolatedHome()
    const sessionId = "dead-pid-session"
    const lock = join(sessionRoot(sessionId), "lock")
    await mkdir(lock, { recursive: true, mode: 0o700 })
    const dead = await exitedPid()
    await writeFile(join(lock, "owner.json"), JSON.stringify({ pid: dead, at: Date.now() }), { mode: 0o600 })

    const value = await withSession(sessionId, async (store) => {
      await store.save({
        cwd: "/tmp/repo",
        repository: "/tmp/repo",
        recording: "disabled",
        ended: false,
        seen: [],
      })
      return (await store.read())?.cwd
    })

    expect(value).toBe("/tmp/repo")
    expect(existsSync(lock)).toBe(false)
  })

  test("#given lock with live PID older than 30s #when withSession runs #then reclaims stale lock", async () => {
    await makeIsolatedHome()
    const sessionId = "stale-age-session"
    const lock = join(sessionRoot(sessionId), "lock")
    await mkdir(lock, { recursive: true, mode: 0o700 })
    await writeFile(join(lock, "owner.json"), JSON.stringify({ pid: process.pid, at: Date.now() - 35_000 }), {
      mode: 0o600,
    })

    const entered = await withSession(sessionId, async () => true)

    expect(entered).toBe(true)
    expect(existsSync(lock)).toBe(false)
  })

  test("#given orphan lock without owner.json older than 5s #when withSession runs #then reclaims orphan lock", async () => {
    await makeIsolatedHome()
    const sessionId = "orphan-lock-session"
    const lock = join(sessionRoot(sessionId), "lock")
    await mkdir(lock, { recursive: true, mode: 0o700 })
    const old = new Date(Date.now() - 10_000)
    await utimes(lock, old, old)

    const entered = await withSession(sessionId, async () => true)

    expect(entered).toBe(true)
    expect(existsSync(lock)).toBe(false)
  })

  test("#given a dead-PID lock #when several callers recover it at once #then only one is inside the session at a time", async () => {
    await makeIsolatedHome()
    const sessionId = "concurrent-recovery-session"
    const lock = join(sessionRoot(sessionId), "lock")
    await mkdir(lock, { recursive: true, mode: 0o700 })
    await writeFile(join(lock, "owner.json"), JSON.stringify({ pid: await exitedPid(), at: Date.now() }), {
      mode: 0o600,
    })
    let inside = 0
    let peak = 0

    const entered = await Promise.all(
      Array.from({ length: 16 }, () =>
        withSession(sessionId, async () => {
          inside += 1
          peak = Math.max(peak, inside)
          await new Promise<void>((resolve) => setImmediate(resolve))
          inside -= 1
          return true
        }),
      ),
    )

    expect(entered).toEqual(Array(16).fill(true))
    expect(peak).toBe(1)
    expect(existsSync(lock)).toBe(false)
  })

  test("#given a reclaim guard abandoned by a killed recoverer #when withSession meets a dead-PID lock #then the guard expires and the lock is recovered", async () => {
    await makeIsolatedHome()
    const sessionId = "abandoned-guard-session"
    const lock = join(sessionRoot(sessionId), "lock")
    await mkdir(lock, { recursive: true, mode: 0o700 })
    await writeFile(join(lock, "owner.json"), JSON.stringify({ pid: await exitedPid(), at: Date.now() }), {
      mode: 0o600,
    })
    const guard = `${lock}.reclaim`
    await mkdir(guard, { mode: 0o700 })
    const old = new Date(Date.now() - 10_000)
    await utimes(guard, old, old)

    const entered = await withSession(sessionId, async () => true)

    expect(entered).toBe(true)
    expect(existsSync(lock)).toBe(false)
    expect(existsSync(guard)).toBe(false)
  })

  test("#given the lock was reclaimed by another owner during the session #when withSession releases #then the new owner's lock stays", async () => {
    await makeIsolatedHome()
    const sessionId = "successor-lock-session"
    const lock = join(sessionRoot(sessionId), "lock")
    const successor = JSON.stringify({ pid: process.pid, at: Date.now() })

    await withSession(sessionId, async () => {
      await writeFile(join(lock, "owner.json"), successor, { mode: 0o600 })
    })

    expect(await readFile(join(lock, "owner.json"), "utf8")).toBe(successor)
  })

  test("#given active lock held by live PID #when withSession runs #then does not reclaim and throws lock_timeout", async () => {
    await makeIsolatedHome()
    const sessionId = "live-lock-session"
    const lock = join(sessionRoot(sessionId), "lock")
    await mkdir(lock, { recursive: true, mode: 0o700 })
    await writeFile(join(lock, "owner.json"), JSON.stringify({ pid: process.pid, at: Date.now() }), { mode: 0o600 })

    await expect(withSession(sessionId, async () => true)).rejects.toThrow(/lock/i)
    expect(existsSync(lock)).toBe(true)
  })
})
