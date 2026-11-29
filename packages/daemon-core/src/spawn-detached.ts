import { spawn } from "node:child_process"
import { closeSync, existsSync, openSync, writeSync } from "node:fs"
import { dirname, isAbsolute } from "node:path"
import { argv0, execPath } from "node:process"
import { ensurePrivateDirectory } from "./private-files.ts"
export function spawnDaemonProcess(input: {
  executable: string
  args: readonly string[]
  env: NodeJS.ProcessEnv
  logPath: string
}): void {
  ensurePrivateDirectory(dirname(input.logPath))
  const fd = openSync(input.logPath, "a", 0o600)
  try {
    const child = spawn(input.executable, input.args, {
      detached: true,
      stdio: ["ignore", fd, fd],
      windowsHide: true,
      env: { ...input.env, BUN_BE_BUN: "1" },
    })
    child.once("spawn", () => closeSync(fd))
    child.once("error", (error) => {
      try {
        writeSync(fd, `failed to spawn daemon: ${error.message}\n`)
      } finally {
        closeSync(fd)
      }
    })
    child.unref()
  } catch (error) {
    closeSync(fd)
    throw error
  }
}
export function resolveDaemonNodeExecutable(
  cachedExecPath: string = execPath,
  originalArgv0: string = argv0,
  pathExists: (path: string) => boolean = existsSync,
): string {
  if (pathExists(cachedExecPath)) return cachedExecPath
  if (isAbsolute(originalArgv0) && pathExists(originalArgv0)) return originalArgv0
  return "node"
}
