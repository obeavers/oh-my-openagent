import {
  mkdtempSync,
  lstatSync,
  symlinkSync,
  readFileSync,
  mkdirSync,
  writeFileSync,
  rmSync,
  existsSync,
  statSync,
} from "node:fs"
import { createServer, type Server } from "node:net"
import { once } from "node:events"
import { dirname, join } from "node:path"
import { tmpdir } from "node:os"
import { afterEach, describe, it, expect } from "bun:test"
import {
  acquireStartupLease,
  DaemonAlreadyRunningError,
  DaemonStartupDeferredError,
  UnsafePrivateDirectoryError,
  readDaemonOwner,
  writeDaemonOwner,
  ensurePrivateDirectory,
  daemonEndpointPaths,
  type DaemonEndpointPaths as DaemonPaths,
} from "./index.ts"
const tempDirectories: string[] = []
afterEach(() => {
  for (const path of tempDirectories.splice(0)) rmSync(path, { recursive: true, force: true })
})
function tempPaths() {
  const dir = mkdtempSync(join(tmpdir(), "lease-"))
  tempDirectories.push(dir)
  const paths = daemonEndpointPaths({ dir, basename: "test", pipePrefix: "test" })
  if (process.platform !== "win32" && dirname(paths.socket) !== dir) tempDirectories.push(dirname(paths.socket))
  return paths
}
const DEAD_PID = 9_999_999

function writeDeadOwner(paths: DaemonPaths, endpoint: Record<string, unknown>): void {
  mkdirSync(paths.dir, { recursive: true })
  writeFileSync(paths.auth, "old-token", { mode: 0o600 })
  writeFileSync(paths.owner, JSON.stringify({ pid: DEAD_PID, nonce: "dead", startedAt: "old", endpoint }), {
    mode: 0o600,
  })
  writeFileSync(paths.pid, `${DEAD_PID}\n`, { mode: 0o600 })
  writeFileSync(paths.endpoint, paths.socket, { mode: 0o600 })
}

describe("private daemon state", () => {
  it("given a pre-existing private directory owned by another uid when checking ownership then it is rejected deterministically", () => {
    if (process.platform === "win32" || typeof process.getuid !== "function") return
    const root = mkdtempSync(join(tmpdir(), "lsp-daemon-wrong-owner-"))
    tempDirectories.push(root)
    const currentUid = process.getuid()
    const realStats = lstatSync(root)

    expect(() =>
      ensurePrivateDirectory(root, {
        currentUid: () => currentUid,
        lstat: (target) => ({
          ...lstatSync(target),
          isDirectory: () => realStats.isDirectory(),
          isSymbolicLink: () => realStats.isSymbolicLink(),
          uid: currentUid + 1,
        }),
      }),
    ).toThrow(expect.objectContaining({ code: "unsafe_private_directory", reason: "wrong_owner" }))
  })

  it("given a dead owner when the owner file is rewritten by another writer during validation then startup defers and leaves the new owner untouched", async () => {
    const paths = tempPaths()
    writeDeadOwner(paths, { path: paths.socket })
    const pingOwner = async () => {
      writeFileSync(
        paths.owner,
        JSON.stringify({ pid: DEAD_PID - 1, nonce: "other", startedAt: "newer", endpoint: { path: paths.socket } }),
        { mode: 0o600 },
      )
      return null
    }

    await expect(acquireStartupLease(paths, pingOwner)).rejects.toMatchObject({
      code: "daemon_startup_deferred",
      reason: "owner_changed_during_cleanup",
    })
    expect(readDaemonOwner(paths)?.nonce).toBe("other")
    expect(readFileSync(paths.auth, "utf8").trim()).toBe("old-token")
    expect(existsSync(paths.lock)).toBe(false)
  })

  it("given a startup lease when another caller starts then it defers or verifies the owner", async () => {
    const paths = tempPaths()
    const lease = await acquireStartupLease(paths, async () => null)
    writeDaemonOwner(paths, lease.owner)
    try {
      const busy = acquireStartupLease(paths, async () => null)
      await expect(busy).rejects.toBeInstanceOf(DaemonStartupDeferredError)
      await expect(busy).rejects.toMatchObject({ reason: "startup_lock_busy" })
      const running = acquireStartupLease(paths, async () => lease.owner)
      await expect(running).rejects.toBeInstanceOf(DaemonAlreadyRunningError)
      await expect(running).rejects.toMatchObject({ code: "daemon_already_running" })
      if (process.platform !== "win32") {
        expect(statSync(paths.dir).mode & 0o777).toBe(0o700)
        expect(statSync(paths.auth).mode & 0o777).toBe(0o600)
      }
    } finally {
      lease.lock.release()
    }
  })
  it("given a dead owner when taking its lease then its old token cannot authenticate", async () => {
    const paths = tempPaths()
    writeDeadOwner(paths, { path: paths.socket })
    const lease = await acquireStartupLease(paths, async () => null)
    try {
      expect(lease.token).not.toBe("old-token")
    } finally {
      lease.lock.release()
    }
  })
  it("given a socket orphaned by a killed daemon without an owner file when taking the lease then it is removed and the endpoint can listen", async () => {
    if (process.platform === "win32") return
    // given
    const paths = tempPaths()
    mkdirSync(dirname(paths.socket), { recursive: true })
    const child = Bun.spawn(
      [
        process.execPath,
        "-e",
        `require("node:net").createServer().listen(${JSON.stringify(paths.socket)}, () => process.kill(process.pid, "SIGKILL"))`,
      ],
      { stdout: "ignore", stderr: "ignore" },
    )
    await child.exited
    expect(lstatSync(paths.socket).isSocket()).toBe(true)
    expect(existsSync(paths.owner)).toBe(false)
    // when
    const lease = await acquireStartupLease(paths, async () => null)
    // then
    try {
      expect(existsSync(paths.socket)).toBe(false)
      const server: Server = createServer()
      const listening = once(server, "listening")
      server.listen(paths.socket)
      await listening
      server.close()
    } finally {
      lease.lock.release()
    }
  })
  it("given a live listener on the socket without an owner file when taking the lease then startup defers and keeps it", async () => {
    if (process.platform === "win32") return
    // given
    const paths = tempPaths()
    mkdirSync(dirname(paths.socket), { recursive: true })
    const server = createServer()
    const listening = once(server, "listening")
    server.listen(paths.socket)
    await listening
    try {
      // when
      const lease = acquireStartupLease(paths, async () => null)
      // then
      await expect(lease).rejects.toMatchObject({ code: "daemon_startup_deferred", reason: "orphan_socket_live" })
      expect(lstatSync(paths.socket).isSocket()).toBe(true)
    } finally {
      server.close()
    }
  })
  it("given a symlink when securing the socket directory then it is refused", () => {
    if (process.platform === "win32") return
    const paths = tempPaths(),
      target = join(paths.dir, "link")
    symlinkSync(paths.dir, target)
    const check = () => ensurePrivateDirectory(target)
    expect(check).toThrow(UnsafePrivateDirectoryError)
    expect(check).toThrow(expect.objectContaining({ reason: "symlink" }))
  })
  it("given a different inode after chmod when validating then it is refused", () => {
    if (process.platform === "win32") return
    const paths = tempPaths(),
      stats = lstatSync(paths.dir)
    let count = 0
    expect(() =>
      ensurePrivateDirectory(paths.dir, {
        lstat: () => ({ ...stats, ino: stats.ino + count++, isDirectory: () => true, isSymbolicLink: () => false }),
      }),
    ).toThrow(expect.objectContaining({ reason: "changed_during_chmod" }))
  })
  it("given an owner record whose live pid was recycled with a different start identity when taking the lease then startup reclaims cleanly", async () => {
    // given
    const paths = tempPaths()
    writeFileSync(
      paths.owner,
      JSON.stringify({
        pid: process.pid,
        startIdentity: "1001",
        instanceId: "recycled-owner",
        protocolVersion: 1,
        startedAt: "2026-01-01T00:00:00.000Z",
        endpoint: { kind: "unix", path: paths.socket },
      }),
    )
    // when
    const lease = await acquireStartupLease(paths, async () => null, {
      readStartIdentity: (pid) => (pid === process.pid ? "9999" : undefined),
    })
    // then
    try {
      expect(lease.owner.pid).toBe(process.pid)
      expect(lease.owner.startIdentity).toBe("9999")
      expect(lease.owner.instanceId).not.toBe("recycled-owner")
    } finally {
      lease.lock.release()
    }
  })
})
