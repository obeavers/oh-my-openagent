import { afterEach, beforeEach, expect, test } from "bun:test"
import { chmod, lstat, mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { digest, workspaceRoots } from "./workspace-paths"

let temp = ""
let home = ""
let repository = ""
beforeEach(async () => {
  temp = await realpath(await mkdtemp(join(tmpdir(), "workspace-paths-")))
  home = join(temp, "home")
  repository = join(temp, "repo")
  await Promise.all([mkdir(home), mkdir(repository)])
})
afterEach(async () => {
  await rm(temp, { recursive: true, force: true })
})

test("#given a sandbox root behind a symlink with a trailing slash #when roots resolve #then the canonical root is used", async () => {
  // given
  await mkdir(join(temp, "sandboxes"))
  await symlink(join(temp, "sandboxes"), join(temp, "linked"))

  // when
  const roots = await workspaceRoots({ home, repository, sandboxRoot: `${join(temp, "linked")}/` })

  // then
  expect(roots.sandboxes).toBe(join(temp, "sandboxes", digest(repository)))
})

test("#given group-writable state directories we own #when roots resolve #then they are tightened instead of refused", async () => {
  // given
  await mkdir(join(home, ".omo", "atomic"), { recursive: true })
  await chmod(join(home, ".omo"), 0o775)
  await chmod(join(home, ".omo", "atomic"), 0o775)

  // when
  const roots = await workspaceRoots({ home, repository })

  // then
  expect(roots.home).toBe(home)
  // Mode bits carry ownership only where POSIX user ids exist; Windows relies on ACLs.
  if (process.getuid)
    for (const path of [join(home, ".omo"), join(home, ".omo", "atomic")])
      expect((await lstat(path)).mode & 0o022).toBe(0)
})

test("#given a platform without POSIX user ids #when roots resolve #then ownership checks do not refuse the roots", async () => {
  // given
  const getuid = process.getuid
  Object.defineProperty(process, "getuid", { value: undefined, configurable: true, writable: true })

  // when
  const roots = workspaceRoots({ home, repository }).finally(() => {
    Object.defineProperty(process, "getuid", { value: getuid, configurable: true, writable: true })
  })

  // then
  expect((await roots).repository).toBe(repository)
})
