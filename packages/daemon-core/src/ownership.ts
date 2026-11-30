import { randomUUID } from "node:crypto"
import { existsSync, lstatSync, readFileSync, statSync, unlinkSync } from "node:fs"
import { dirname } from "node:path"

import { tryAcquireLock, type LockHandle, isProcessAlive, unlinkQuietly } from "./file-lock.ts"
import { removeDeadSocket } from "./dead-socket.ts"
import { readAuthToken, readOrCreateAuthToken, rotateAuthToken } from "./auth-envelope.ts"
import { ensurePrivateDirectory, writePrivateFile } from "./private-files.ts"
import type { DaemonEndpointPaths } from "./endpoint-paths.ts"

export type EndpointIdentity =
  | { readonly kind: "unix"; readonly path: string; readonly dev: number; readonly ino: number }
  | { readonly kind: "windows"; readonly path: string }
  | { readonly kind: "missing"; readonly path: string }

export type DaemonOwner = {
  readonly pid: number
  readonly nonce: string
  readonly startedAt: string
  readonly endpoint: EndpointIdentity
  readonly startIdentity?: string
}

export type StartIdentityReader = (pid: number) => Promise<string | null> | string | null

export type StartupLeaseOptions = {
  readonly readStartIdentity?: StartIdentityReader
}

export type StartupLease = {
  readonly lock: LockHandle
  readonly token: string
  readonly owner: DaemonOwner
}

export class DaemonAlreadyRunningError extends Error {
  override readonly name = "DaemonAlreadyRunningError"
  readonly code = "daemon_already_running"
}

export class DaemonStartupDeferredError extends Error {
  override readonly name = "DaemonStartupDeferredError"
  readonly code = "daemon_startup_deferred"

  constructor(
    readonly reason: string,
    label: string,
  ) {
    super(`${label} startup deferred: ${reason}`)
  }
}

export type OwnerPing = {
  readonly pid: number
  readonly nonce: string
  readonly startedAt: string
  readonly endpoint: EndpointIdentity
}

export async function acquireStartupLease(
  paths: DaemonEndpointPaths,
  pingOwner: (token: string) => Promise<OwnerPing | null>,
  options: StartupLeaseOptions = {},
): Promise<StartupLease> {
  const readStartIdentity = options.readStartIdentity ?? defaultReadStartIdentity
  ensureDaemonDirectories(paths)
  const lock = tryAcquireLock(paths.lock)
  if (!lock) {
    const token = readAuthToken(paths)
    if (token && (await pingOwner(token))) throw new DaemonAlreadyRunningError(`${paths.label} already running`)
    throw new DaemonStartupDeferredError("startup_lock_busy", paths.label)
  }
  try {
    const token = await validateExistingOwner(paths, pingOwner, readStartIdentity)
    return { lock, token, owner: await newOwner(paths, readStartIdentity) }
  } catch (error) {
    lock.release()
    throw error
  }
}

export function ensureDaemonDirectories(paths: DaemonEndpointPaths): void {
  ensurePrivateDirectory(paths.dir)
  if (process.platform !== "win32") ensurePrivateDirectory(dirname(paths.socket))
}

export function readDaemonOwner(paths: DaemonEndpointPaths): DaemonOwner | null {
  try {
    return parseOwner(JSON.parse(readFileSync(paths.owner, "utf8")))
  } catch (error) {
    if (error instanceof Error) return null
    throw error
  }
}

export function writeDaemonOwner(paths: DaemonEndpointPaths, owner: DaemonOwner): void {
  writePrivateFile(paths.pid, `${owner.pid}\n`)
  writePrivateFile(paths.endpoint, owner.endpoint.path)
  writePrivateFile(paths.owner, `${JSON.stringify(owner)}\n`)
}

export function removeDaemonMetadataForOwner(paths: DaemonEndpointPaths, owner: DaemonOwner): void {
  const current = readDaemonOwner(paths)
  if (!current || !sameOwner(current, owner)) return
  unlinkQuietly(paths.socket)
  unlinkQuietly(paths.pid)
  unlinkQuietly(paths.endpoint)
  unlinkQuietly(paths.owner)
}

export function endpointIdentity(endpointPath: string): EndpointIdentity {
  if (process.platform === "win32") return { kind: "windows", path: endpointPath }
  try {
    const stats = statSync(endpointPath)
    return { kind: "unix", path: endpointPath, dev: stats.dev, ino: stats.ino }
  } catch (error) {
    if (error instanceof Error) return { kind: "missing", path: endpointPath }
    throw error
  }
}

export function sameEndpoint(a: EndpointIdentity, b: EndpointIdentity): boolean {
  if (a.kind !== b.kind || a.path !== b.path) return false
  switch (a.kind) {
    case "unix":
      return b.kind === "unix" && a.dev === b.dev && a.ino === b.ino
    case "windows":
      return true
    case "missing":
      return true
  }
}

export function sameOwner(a: DaemonOwner, b: DaemonOwner): boolean {
  return (
    a.pid === b.pid &&
    a.nonce === b.nonce &&
    sameEndpoint(a.endpoint, b.endpoint) &&
    (a.startIdentity === undefined || b.startIdentity === undefined || a.startIdentity === b.startIdentity)
  )
}

async function validateExistingOwner(
  paths: DaemonEndpointPaths,
  pingOwner: (token: string) => Promise<OwnerPing | null>,
  readStartIdentity: StartIdentityReader,
): Promise<string> {
  let token = readOrCreateAuthToken(paths)
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const owner = readDaemonOwner(paths)
    if (!owner) {
      if ((await removeDeadSocket(paths.socket)) === "live")
        throw new DaemonStartupDeferredError("orphan_socket_live", paths.label)
      return token
    }
    const ping = await pingOwner(token)
    if (ping && owner.nonce === ping.nonce && sameEndpoint(owner.endpoint, ping.endpoint)) {
      throw new DaemonAlreadyRunningError(`${paths.label} already running`)
    }
    if (ping) continue
    if (await isOwnerProcessAlive(owner, readStartIdentity)) {
      throw new DaemonStartupDeferredError("owner_pid_live_unreachable", paths.label)
    }
    // Compare the two file reads only: a live socket stat drifts across reboots (st_dev, tmpfs) while the pid is dead.
    const reread = readDaemonOwner(paths)
    if (!reread || !sameOwner(reread, owner)) {
      throw new DaemonStartupDeferredError("owner_changed_during_cleanup", paths.label)
    }
    cleanupDeadOwner(paths, owner)
    token = rotateAuthToken(paths)
    return token
  }
  throw new DaemonStartupDeferredError("reachable_owner_mismatch", paths.label)
}

async function isOwnerProcessAlive(owner: DaemonOwner, readStartIdentity: StartIdentityReader): Promise<boolean> {
  if (!isProcessAlive(owner.pid)) return false
  if (owner.startIdentity === undefined) return true
  const current = await safeReadStartIdentity(readStartIdentity, owner.pid)
  return current === null || current === owner.startIdentity
}

async function safeReadStartIdentity(readStartIdentity: StartIdentityReader, pid: number): Promise<string | null> {
  try {
    const identity = await readStartIdentity(pid)
    return typeof identity === "string" && identity.length > 0 ? identity : null
  } catch (error) {
    if (error instanceof Error) return null
    throw error
  }
}

function defaultReadStartIdentity(pid: number): string | null {
  if (process.platform !== "linux" || !Number.isInteger(pid) || pid <= 0) return null
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8")
    const endOfComm = stat.lastIndexOf(")")
    if (endOfComm === -1) return null
    const fields = stat
      .slice(endOfComm + 2)
      .trim()
      .split(/\s+/)
    const startTime = fields[19]
    return startTime && /^\d+$/.test(startTime) ? `linux-proc-start:${startTime}` : null
  } catch (error) {
    if (error instanceof Error) return null
    throw error
  }
}

function cleanupDeadOwner(paths: DaemonEndpointPaths, owner: DaemonOwner): void {
  if (process.platform !== "win32" && existsSync(owner.endpoint.path)) {
    const stat = lstatSync(owner.endpoint.path)
    if (stat.isSocket()) unlinkSync(owner.endpoint.path)
  }
  unlinkQuietly(paths.pid)
  unlinkQuietly(paths.endpoint)
  unlinkQuietly(paths.owner)
}

async function newOwner(paths: DaemonEndpointPaths, readStartIdentity: StartIdentityReader): Promise<DaemonOwner> {
  const startIdentity = await safeReadStartIdentity(readStartIdentity, process.pid)
  return {
    pid: process.pid,
    nonce: randomUUID(),
    startedAt: new Date().toISOString(),
    endpoint: endpointIdentity(paths.socket),
    ...(startIdentity !== null ? { startIdentity } : {}),
  }
}

function parseOwner(value: unknown): DaemonOwner | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  const pid = Reflect.get(value, "pid")
  const nonce = Reflect.get(value, "nonce")
  const startedAt = Reflect.get(value, "startedAt")
  const endpoint = parseEndpoint(Reflect.get(value, "endpoint"))
  const startIdentity = Reflect.get(value, "startIdentity")
  if (typeof pid !== "number" || typeof nonce !== "string" || typeof startedAt !== "string" || !endpoint) return null
  if (startIdentity !== undefined && (typeof startIdentity !== "string" || startIdentity.length === 0)) return null
  return { pid, nonce, startedAt, endpoint, ...(startIdentity !== undefined ? { startIdentity } : {}) }
}

function parseEndpoint(value: unknown): EndpointIdentity | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  const kind = Reflect.get(value, "kind")
  const path = Reflect.get(value, "path")
  if (typeof path !== "string") return null
  if (kind === undefined) return endpointIdentity(path)
  if (kind === "windows") return { kind, path }
  if (kind === "missing") return { kind, path }
  const dev = Reflect.get(value, "dev")
  const ino = Reflect.get(value, "ino")
  if (kind === "unix" && typeof dev === "number" && typeof ino === "number") return { kind, path, dev, ino }
  return null
}
