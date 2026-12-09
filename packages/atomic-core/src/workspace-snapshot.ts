import { createHash } from "node:crypto"
import { constants } from "node:fs"
import { lstat, open, readlink, realpath } from "node:fs/promises"
import { dirname } from "node:path"
import type { AtomicClient } from "./client"
import type { AtomicWorkspaceDescriptor } from "./workspace-descriptor"
import { atomicHash } from "./workspace-descriptor"
import { verifiedSandbox } from "./workspace-owner"
import { absent, sandboxCwd, workspaceError } from "./workspace-paths"

const SNAPSHOT_BATCH_CONCURRENCY = 8

export function sameSet(left: readonly string[], right: readonly string[]) {
  const members = new Set(left)
  return (
    members.size === left.length &&
    new Set(right).size === right.length &&
    left.length === right.length &&
    right.every((item) => members.has(item))
  )
}

export async function viewSnapshot(
  client: AtomicClient,
  cwd: string,
  view: string,
  receipt?: AtomicWorkspaceDescriptor["stopped_source"],
  fork?: Pick<AtomicWorkspaceDescriptor, "base_state" | "run_base_count" | "source_view">,
  prefetchedListing?: Awaited<ReturnType<AtomicClient["viewList"]>>,
) {
  const listing = prefetchedListing ?? (await client.viewList({ cwd }))
  const matches = listing.views.filter((item) => item.name === view)
  const item = matches[0]
  if (
    listing.repository_root !== cwd ||
    matches.length !== 1 ||
    item === undefined ||
    !atomicHash.safeParse(item.state).success
  ) {
    throw workspaceError(
      "ownership_mismatch",
      "view snapshot",
      "The expected view does not identify a unique local graph.",
    )
  }
  const log = await client.log({ cwd, view, all: true })
  const hashes = log.map((entry) => entry.hash)
  // Atomic 0.22.1 can count the current parent's history for a draft whose log is still anchored.
  const matchesStoppedSource = receipt?.state === item.state && sameSet(receipt.hashes, hashes)
  const anchoredFork =
    fork?.run_base_count !== undefined &&
    item.parent === fork.source_view &&
    item.scope === "draft" &&
    Number.isSafeInteger(item.own_change_count) &&
    item.own_change_count >= 0 &&
    hashes.length === fork.run_base_count + item.own_change_count &&
    log[0]?.state === item.state &&
    log[item.own_change_count]?.state === fork.base_state
  if (
    (hashes.length !== item.change_count && !matchesStoppedSource && !anchoredFork) ||
    new Set(hashes).size !== hashes.length ||
    !hashes.every((hash) => atomicHash.safeParse(hash).success)
  ) {
    throw workspaceError("invalid_response", "view snapshot", "Could not verify a complete set of view changes.")
  }
  return { state: item.state, hashes }
}

export async function promotionSnapshot(client: AtomicClient, descriptor: AtomicWorkspaceDescriptor) {
  const source = await verifiedSandbox(client, descriptor)
  const cwd = descriptor.repository_root
  const target = await client.status({ cwd })
  if (target.repository_root !== cwd || target.view !== descriptor.target_view) {
    throw workspaceError(
      "ownership_mismatch",
      "promotion snapshot",
      "Canonical working copy is not on the assigned target.",
    )
  }
  if (!target.clean || target.entries.length !== 0) {
    throw workspaceError(
      "invalid_input",
      "promotion snapshot",
      "The target working copy must be clean. OmO does not stash user changes.",
    )
  }
  const listing = await client.viewList({ cwd })
  const [member, canonical] = await Promise.all([
    viewSnapshot(client, cwd, descriptor.view, descriptor.stopped_source, undefined, listing),
    viewSnapshot(client, cwd, descriptor.target_view, undefined, undefined, listing),
  ])
  if (source.state !== member.state || target.state !== canonical.state) {
    throw workspaceError(
      "promotion_conflict",
      "promotion snapshot",
      "Atomic working copy and view states do not agree.",
    )
  }
  return { source: member, target: canonical, sourceStatus: source }
}

export async function stoppedSourceProjection(
  client: AtomicClient,
  descriptor: AtomicWorkspaceDescriptor,
  status: Awaited<ReturnType<typeof verifiedSandbox>>,
) {
  if (!status.clean || status.entries.length !== 0) return undefined
  const cwd = descriptor.repository_root
  const listing = await client.viewList({ cwd })
  const [source, targetSnapshot] = await Promise.all([
    viewSnapshot(client, cwd, descriptor.view, undefined, descriptor, listing),
    viewSnapshot(client, cwd, descriptor.target_view, undefined, undefined, listing),
  ])
  const target = new Set(targetSnapshot.hashes)
  if (status.state !== source.state) {
    throw workspaceError("promotion_conflict", "stop", "The sandbox and source view states do not agree.")
  }
  const paths = await reviewedPaths(
    client,
    cwd,
    source.hashes.filter((hash) => !target.has(hash)),
  )
  return { ...source, files: [...(await fileProjection(descriptor.sandbox_dir, paths))] }
}

// E1: the shared file index can label a later sibling addition deleted in an unchanged child.
export async function verifyChildDeletions(client: AtomicClient, descriptor: AtomicWorkspaceDescriptor) {
  const status = await verifiedSandbox(client, descriptor)
  const deletions = status.entries.filter(({ code }) => code === "D")
  const cwd = descriptor.repository_root
  for (let index = 0; index < deletions.length; index += SNAPSHOT_BATCH_CONCURRENCY) {
    const batch = deletions.slice(index, index + SNAPSHOT_BATCH_CONCURRENCY)
    await Promise.all(
      batch.map(async ({ path }) => {
        const [last] = await client.log({ cwd, view: descriptor.view, all: true, path, limit: 1 })
        const change = last && (await client.change({ cwd, hash: last.hash }))
        const hunks = change?.hunks.filter((h) => h.path === path)
        if (!hunks?.length || hunks.some((h) => h.hunk_type === "FileDel")) {
          throw workspaceError(
            "promotion_conflict",
            "child recording",
            "Deletion has no live file in the child's recorded history.",
          )
        }
      }),
    )
  }
}

export function sourceFilesVerified(input: {
  readonly status: Awaited<ReturnType<typeof verifiedSandbox>>
  readonly receipt: AtomicWorkspaceDescriptor["stopped_source"]
  readonly files: ReadonlyMap<string, string>
  readonly targetPaths: ReadonlySet<string>
}) {
  const { status, receipt, files, targetPaths } = input
  if (status.clean && status.entries.length === 0) return true
  if (receipt?.state !== status.state || status.entries.length === 0) return false
  const settled = new Map(receipt.files)
  return status.entries.every(
    ({ code, path }) =>
      code === "M" && targetPaths.has(path) && settled.has(path) && settled.get(path) === files.get(path),
  )
}

async function projectSinglePath(root: string, name: string): Promise<readonly [string, string]> {
  const path = sandboxCwd(root, name)
  if (path === root) throw workspaceError("unsafe_path", "file projection", "A change names the root directory.")
  try {
    const info = await lstat(path)
    if ((await realpath(dirname(path))) !== dirname(path)) {
      throw workspaceError("unsafe_path", "file projection", "A reviewed file is reached through a symlink.")
    }
    const mode = info.mode & 0o111
    // A tracked link is content: record its target text and never follow it out of the root.
    if (info.isSymbolicLink()) {
      const target = await readlink(path)
      return [name, `symlink:${process.platform === "win32" ? target.replaceAll("\\", "/") : target}`]
    }
    if (info.isDirectory()) {
      return [name, `directory:${mode}`]
    }
    if (info.isFile()) {
      await using file = await open(
        path,
        constants.O_RDONLY |
          (process.platform === "win32" ? 0 : (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)),
      )
      const hash = createHash("sha256")
      for await (const chunk of file.createReadStream({ autoClose: false })) hash.update(chunk)
      return [name, `file:${mode}:${hash.digest("hex")}`]
    }
    throw workspaceError("unsafe_path", "file projection", "A reviewed path is not a regular file or directory.")
  } catch (error) {
    if (!absent(error)) throw error
    return [name, "absent"]
  }
}

export async function fileProjection(root: string, paths: readonly string[]) {
  const result = new Map<string, string>()
  for (let index = 0; index < paths.length; index += SNAPSHOT_BATCH_CONCURRENCY) {
    const batch = paths.slice(index, index + SNAPSHOT_BATCH_CONCURRENCY)
    const entries = await Promise.all(batch.map((name) => projectSinglePath(root, name)))
    for (const [name, digest] of entries) result.set(name, digest)
  }
  return result
}

export async function reviewedPaths(client: AtomicClient, cwd: string, hashes: readonly string[]) {
  const paths = new Set<string>()
  for (let index = 0; index < hashes.length; index += SNAPSHOT_BATCH_CONCURRENCY) {
    const batch = hashes.slice(index, index + SNAPSHOT_BATCH_CONCURRENCY)
    const changes = await Promise.all(
      batch.map(async (hash) => {
        const change = await client.change({ cwd, hash })
        if (change.hash !== hash || change.hunks.length === 0) {
          throw workspaceError(
            "invalid_response",
            "change",
            "Could not verify the reviewed change and its affected paths.",
          )
        }
        return change
      }),
    )
    for (const change of changes) {
      for (const hunk of change.hunks) paths.add(hunk.path)
    }
  }
  return [...paths].sort()
}
