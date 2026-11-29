import { createHash } from "node:crypto"
import { homedir, tmpdir, userInfo } from "node:os"
import * as path from "node:path"
const MAX_SOCKET_PATH_LENGTH = 100

export interface DaemonPathOperations {
  readonly isAbsolute: (value: string) => boolean
  readonly join: (...parts: string[]) => string
  readonly resolve: (...parts: string[]) => string
}

export interface DaemonPlatform {
  readonly platform: NodeJS.Platform
  readonly homedir: () => string
  readonly tmpdir: () => string
  readonly getuid: () => number | undefined
  readonly username: () => string
  readonly path: DaemonPathOperations
}

export interface DaemonEndpointPaths {
  readonly label: string
  readonly dir: string
  readonly socket: string
  readonly lock: string
  readonly pid: string
  readonly auth: string
  readonly endpoint: string
  readonly owner: string
  readonly log: string
}

export function daemonEndpointPaths(
  input: { dir: string; basename: string; pipePrefix: string; label?: string },
  platform: DaemonPlatform = defaultDaemonPlatform(),
): DaemonEndpointPaths {
  const dir = platform.path.resolve(input.dir),
    base = platform.path.join(dir, input.basename)
  const natural = base + ".sock",
    hash = shortDigest(dir)
  const shortName = `${input.pipePrefix}-${hash}`
  const shortSocket = platform.path.join(platform.tmpdir(), shortName, input.basename + ".sock")
  const socket =
    platform.platform === "win32"
      ? `\\\\.\\pipe\\${input.pipePrefix}-${shortDigest(`${dir}\0${platform.getuid() ?? "win"}:${platform.username()}:${platform.homedir()}`)}`
      : Buffer.byteLength(natural) < MAX_SOCKET_PATH_LENGTH
        ? natural
        : Buffer.byteLength(shortSocket) < MAX_SOCKET_PATH_LENGTH
          ? shortSocket
          : platform.path.join("/tmp", shortName, input.basename + ".sock")
  return {
    label: input.label ?? input.basename,
    dir,
    socket,
    lock: base + ".lock",
    pid: base + ".pid",
    auth: base + ".auth",
    endpoint: base + ".endpoint",
    owner: base + ".owner",
    log: base + ".log",
  }
}
function defaultDaemonPlatform(): DaemonPlatform {
  return {
    platform: process.platform,
    homedir,
    tmpdir,
    getuid: () => (typeof process.getuid === "function" ? process.getuid() : undefined),
    username: () => userInfo().username,
    path,
  }
}

function shortDigest(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 16)
}
