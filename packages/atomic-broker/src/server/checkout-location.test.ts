import { afterEach, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { brokerPaths } from "../protocol/broker-paths"
import { checkoutLocation } from "./checkout-location"

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { force: true, recursive: true })
})

async function setup(options?: { sandboxRoot?: string }) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "checkout-loc-")))
  roots.push(root)
  const home = join(root, "home")
  const repository = join(root, "repo")
  const brokerDir = join(root, "broker")
  mkdirSync(home, { recursive: true })
  mkdirSync(join(repository, ".atomic"), { recursive: true })
  const sandboxRoot = options?.sandboxRoot ? join(root, options.sandboxRoot) : undefined
  if (sandboxRoot) mkdirSync(sandboxRoot, { recursive: true })
  const paths = await brokerPaths({
    repository,
    sandboxRoot,
    environment: { HOME: home, OMO_ATOMIC_BROKER_DIR: brokerDir },
  })
  const repoKey = createHash("sha256").update(paths.repository).digest("hex")
  const sandboxesRoot = sandboxRoot
    ? join(realpathSync.native(sandboxRoot), repoKey)
    : join(paths.home, ".omo", "atomic", "wt", repoKey)
  mkdirSync(sandboxesRoot, { recursive: true })
  return { root, home, repository: paths.repository, paths, sandboxesRoot }
}

test("given a verified omo-remediate checkout under the default sandboxes root when locating checkout then it succeeds", async () => {
  // given
  const { paths, sandboxesRoot, repository } = await setup()
  const view = "omo-remediate-550e8400-e29b-41d4-a716-446655440000"
  const tree = join(sandboxesRoot, view, "tree")
  const subdir = join(tree, "nested")
  mkdirSync(subdir, { recursive: true })
  writeFileSync(join(tree, ".atomic-sandbox"), JSON.stringify({ canonical: repository, view }))
  // when
  const located = await checkoutLocation(paths, subdir)
  // then
  expect(located).toEqual({ cwd: subdir, checkout: tree })
})

test("given a verified omo-remediate checkout under a custom sandboxRoot when locating checkout then it succeeds", async () => {
  // given
  const { paths, sandboxesRoot, repository } = await setup({ sandboxRoot: "custom-wt" })
  const view = "omo-remediate-abc123_def"
  const tree = join(sandboxesRoot, view, "tree")
  mkdirSync(tree, { recursive: true })
  writeFileSync(join(tree, ".atomic-sandbox"), JSON.stringify({ canonical: repository, view }))
  // when
  const located = await checkoutLocation(paths, tree)
  // then
  expect(located).toEqual({ cwd: tree, checkout: tree })
})

test("given a remediation checkout with mismatched view or canonical repository when locating checkout then it fails with ownership_mismatch", async () => {
  // given
  const { root, paths, sandboxesRoot, repository } = await setup()
  const otherRepo = join(root, "other-repo")
  mkdirSync(join(otherRepo, ".atomic"), { recursive: true })

  const wrongViewDir = join(sandboxesRoot, "omo-remediate-wrong-view", "tree")
  mkdirSync(wrongViewDir, { recursive: true })
  writeFileSync(
    join(wrongViewDir, ".atomic-sandbox"),
    JSON.stringify({ canonical: repository, view: "omo-remediate-other" }),
  )

  const wrongRepoDir = join(sandboxesRoot, "omo-remediate-wrong-repo", "tree")
  mkdirSync(wrongRepoDir, { recursive: true })
  writeFileSync(
    join(wrongRepoDir, ".atomic-sandbox"),
    JSON.stringify({ canonical: otherRepo, view: "omo-remediate-wrong-repo" }),
  )

  const outsideDir = join(root, "stray", "omo-remediate-outside", "tree")
  mkdirSync(outsideDir, { recursive: true })
  writeFileSync(
    join(outsideDir, ".atomic-sandbox"),
    JSON.stringify({ canonical: repository, view: "omo-remediate-outside" }),
  )

  const nonTreeDir = join(sandboxesRoot, "omo-remediate-bad-leaf", "work")
  mkdirSync(nonTreeDir, { recursive: true })
  writeFileSync(
    join(nonTreeDir, ".atomic-sandbox"),
    JSON.stringify({ canonical: repository, view: "omo-remediate-bad-leaf" }),
  )

  // when / then
  await expect(checkoutLocation(paths, wrongViewDir)).rejects.toMatchObject({ code: "ownership_mismatch" })
  await expect(checkoutLocation(paths, wrongRepoDir)).rejects.toMatchObject({ code: "ownership_mismatch" })
  await expect(checkoutLocation(paths, outsideDir)).rejects.toMatchObject({ code: "ownership_mismatch" })
  await expect(checkoutLocation(paths, nonTreeDir)).rejects.toMatchObject({ code: "ownership_mismatch" })
})

test("given a remediation checkout with a symlinked marker when locating checkout then it fails with ownership_mismatch", async () => {
  // given
  const { root, paths, sandboxesRoot, repository } = await setup()
  const view = "omo-remediate-symlink-marker"
  const tree = join(sandboxesRoot, view, "tree")
  mkdirSync(tree, { recursive: true })
  const externalMarker = join(root, "external-marker.json")
  writeFileSync(externalMarker, JSON.stringify({ canonical: repository, view }))
  symlinkSync(externalMarker, join(tree, ".atomic-sandbox"))
  // when / then
  await expect(checkoutLocation(paths, tree)).rejects.toMatchObject({ code: "ownership_mismatch" })
})
