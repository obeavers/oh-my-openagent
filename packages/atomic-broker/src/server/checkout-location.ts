import { createHash } from "node:crypto"
import { lstat, readFile, realpath } from "node:fs/promises"
import { basename, dirname, join, resolve } from "node:path"
import * as z from "zod"
import {
  AtomicError,
  ownsRunCheckout,
  locateAtomicRepository,
  locateRegisteredAtomicWorkspace,
} from "@oh-my-opencode/atomic-core"
import type { BrokerPaths } from "../protocol/broker-paths"

const REMEDIATE_VIEW_NAME = /^omo-remediate-[a-zA-Z0-9_-]{1,128}$/

function isAbsent(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT"
}

async function isCanonicalDirectory(path: string): Promise<boolean> {
  try {
    const info = await lstat(path)
    return info.isDirectory() && !info.isSymbolicLink() && (await realpath(path)) === path
  } catch (error) {
    if (isAbsent(error)) return false
    throw error
  }
}

async function resolveSandboxesRoot(paths: BrokerPaths): Promise<string | undefined> {
  const home = await realpath(paths.home)
  const repository = await realpath(paths.repository)
  const repoKey = createHash("sha256").update(repository).digest("hex")
  let worktrees: string
  if (paths.sandboxRoot !== undefined) {
    try {
      worktrees = await realpath(resolve(paths.sandboxRoot))
    } catch (error) {
      if (isAbsent(error)) return undefined
      throw error
    }
  } else {
    const standard = join(home, ".omo", "atomic", "wt")
    let ancestor = standard
    while (!(await isCanonicalDirectory(ancestor))) {
      const parent = dirname(ancestor)
      if (parent === ancestor) break
      ancestor = parent
    }
    const repoDev = (await lstat(repository)).dev
    const ancestorDev = (await lstat(ancestor)).dev
    worktrees = repoDev === ancestorDev ? standard : join(dirname(repository), ".atomic-sandboxes")
  }
  try {
    return await realpath(join(worktrees, repoKey))
  } catch (error) {
    if (isAbsent(error)) return undefined
    throw error
  }
}

async function ownsRemediationCheckout(paths: BrokerPaths, checkout: string): Promise<boolean> {
  if (basename(checkout) !== "tree") return false
  const base = dirname(checkout)
  const view = basename(base)
  if (!REMEDIATE_VIEW_NAME.test(view)) return false
  const sandboxesRoot = await resolveSandboxesRoot(paths)
  if (sandboxesRoot === undefined || dirname(base) !== sandboxesRoot) return false
  if (!(await isCanonicalDirectory(base)) || !(await isCanonicalDirectory(checkout))) return false
  const markerPath = join(checkout, ".atomic-sandbox")
  let raw: string
  try {
    const info = await lstat(markerPath)
    if (!info.isFile() || info.isSymbolicLink()) return false
    raw = await readFile(markerPath, "utf8")
  } catch (error) {
    if (isAbsent(error)) return false
    throw error
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return false
  }
  const marker = z
    .object({ canonical: z.literal(paths.repository), view: z.literal(view) })
    .safeParse(parsed)
  return marker.success
}

export async function checkoutLocation(paths: BrokerPaths, path: string) {
  const mismatch = () =>
    new AtomicError("ownership_mismatch", { operation: "broker checkout", sideEffectsPossible: false })
  const cwd = await realpath(path)
  const loc = await locateAtomicRepository(cwd)
  if (!loc || loc.repository !== paths.repository) throw mismatch()
  if (
    loc.checkout !== paths.repository &&
    !(await ownsRunCheckout({ ...paths, checkout: loc.checkout })) &&
    !(await ownsRemediationCheckout(paths, loc.checkout))
  ) {
    const registered = await locateRegisteredAtomicWorkspace({
      home: paths.home,
      cwd,
      sandboxRoot: paths.sandboxRoot,
    })
    if (
      registered.kind !== "registered" ||
      registered.descriptor.repository_root !== paths.repository ||
      registered.descriptor.sandbox_dir !== loc.checkout
    )
      throw mismatch()
  }
  return { cwd, checkout: loc.checkout }
}
