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
  const uid = platform.getuid()
  const shortName = `${input.pipePrefix}-${hash}`
  const scopedShortName = uid !== undefined ? `${shortName}-${uid}` : shortName
  const shortSocket = platform.path.join(platform.tmpdir(), scopedShortName, input.basename + ".sock")
  const tmpFallback = platform.path.join("/tmp", scopedShortName, input.basename + ".sock")
  const compactTmp = platform.path.join("/tmp", uid !== undefined ? `omo-${uid}-${hash}` : `omo-${hash}`, "s.sock")
  const minimalTmp = platform.path.join("/tmp", `omo-${shortDigest(`${dir}\0${uid ?? ""}`)}`, "s.sock")
  const unixSocket =
    Buffer.byteLength(natural) < MAX_SOCKET_PATH_LENGTH
      ? natural
      : Buffer.byteLength(shortSocket) < MAX_SOCKET_PATH_LENGTH
        ? shortSocket
        : Buffer.byteLength(tmpFallback) < MAX_SOCKET_PATH_LENGTH
          ? tmpFallback
          : Buffer.byteLength(compactTmp) < MAX_SOCKET_PATH_LENGTH
            ? compactTmp
            : minimalTmp
  if (platform.platform !== "win32" && Buffer.byteLength(unixSocket) >= MAX_SOCKET_PATH_LENGTH) {
    throw new Error(`Unix socket path exceeds ${MAX_SOCKET_PATH_LENGTH - 1} bytes: ${unixSocket}`)
  }
  const socket =
    platform.platform === "win32"
      ? `\\\\.\\pipe\\${input.pipePrefix}-${shortDigest(`${dir}\0${uid ?? "win"}:${platform.username()}:${platform.homedir()}`)}`
      : unixSocket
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
