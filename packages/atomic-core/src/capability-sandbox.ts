import { lstat, mkdtemp, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

async function isOutsideRepositories(path: string): Promise<boolean> {
  for (const marker of [".atomic", ".atomic-sandbox", ".git"]) {
    try {
      await lstat(join(path, marker))
      return false
    } catch (error) {
      if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") throw error
    }
  }
  const parent = dirname(path)
  return parent === path || isOutsideRepositories(parent)
}

export async function inAtomicCapabilitySandbox<T>(
  environment: Readonly<Record<string, string>>,
  probe: (cwd: string, environment: Readonly<Record<string, string>>) => Promise<T>,
): Promise<T | undefined> {
  const parent = await realpath(tmpdir())
  if (!(await isOutsideRepositories(parent))) return undefined
  const cwd = await mkdtemp(join(parent, "omo-atomic-capabilities-"))
  const system = Object.fromEntries(
    Object.entries(environment).filter(([key]) => /^(PATH|SYSTEMROOT|SYSTEMDRIVE|WINDIR|COMSPEC|PATHEXT)$/i.test(key)),
  )
  try {
    return await probe(cwd, {
      ...system,
      HOME: cwd,
      USERPROFILE: cwd,
      XDG_CONFIG_HOME: join(cwd, "config"),
      XDG_DATA_HOME: join(cwd, "data"),
      XDG_CACHE_HOME: join(cwd, "cache"),
      XDG_STATE_HOME: join(cwd, "state"),
      XDG_RUNTIME_DIR: join(cwd, "runtime"),
      TMPDIR: cwd,
      TEMP: cwd,
      TMP: cwd,
      NO_COLOR: "1",
    })
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
}
