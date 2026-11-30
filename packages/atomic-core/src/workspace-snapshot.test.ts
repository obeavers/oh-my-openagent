import { afterEach, beforeEach, expect, test } from "bun:test"
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileProjection } from "./workspace-snapshot"

let temp = ""
let root = ""
beforeEach(async () => {
  temp = await realpath(await mkdtemp(join(tmpdir(), "file-projection-")))
  root = join(temp, "tree")
  await mkdir(join(root, "real"), { recursive: true })
  await writeFile(join(temp, "outside.txt"), "secret")
  await writeFile(join(root, "real", "inner.txt"), "inner")
})
afterEach(async () => {
  await rm(temp, { recursive: true, force: true })
})

test("#given tracked symlinks #when projecting files #then each link is recorded by its target without following it", async () => {
  // given
  await symlink("../outside.txt", join(root, "escape"))
  await symlink("real", join(root, "alias"))

  // when
  const projection = await fileProjection(root, ["escape", "alias"])

  // then
  expect(projection.get("escape")).toBe("symlink:../outside.txt")
  expect(projection.get("alias")).toBe("symlink:real")
})

test("#given a path reached through a symlinked directory #when projecting files #then it is refused", async () => {
  // given
  await symlink("real", join(root, "alias"))

  // when
  const projection = fileProjection(root, ["alias/inner.txt"])

  // then
  await expect(projection).rejects.toMatchObject({ code: "unsafe_path" })
})
