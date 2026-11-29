import { createHash } from "node:crypto"
import { constants } from "node:fs"
import { lstat, open, realpath } from "node:fs/promises"
import { dirname } from "node:path"
import type { AtomicClient } from "./client"
import type { AtomicWorkspaceDescriptor } from "./workspace-descriptor"
import { atomicHash } from "./workspace-descriptor"
import { verifiedSandbox } from "./workspace-owner"
import { absent, sandboxCwd, workspaceError } from "./workspace-paths"

export function sameSet(left: readonly string[], right: readonly string[]) {
  const members = new Set(left)
  return (
    members.size === left.length &&
    new Set(right).size === right.length &&
    left.length === right.length &&
    right.every((item) => members.has(item))
  )
}

export async function viewSnapshot(client: AtomicClient, cwd: string, view: string) {
  const listing = await client.viewList({ cwd })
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
  if (
    hashes.length !== item.change_count ||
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
  if (!source.clean || !target.clean || source.entries.length !== 0 || target.entries.length !== 0) {
    throw workspaceError(
      "invalid_input",
      "promotion snapshot",
      "Both working copies must be clean. OmO does not stash user changes.",
    )
  }
  const member = await viewSnapshot(client, cwd, descriptor.view)
  const canonical = await viewSnapshot(client, cwd, descriptor.target_view)
  if (source.state !== member.state || target.state !== canonical.state) {
    throw workspaceError(
      "promotion_conflict",
      "promotion snapshot",
      "Atomic working copy and view states do not agree.",
    )
  }
  return { source: member, target: canonical }
}

export async function fileProjection(root: string, paths: readonly string[]) {
  const result = new Map<string, string>()
  for (const name of paths) {
    const path = sandboxCwd(root, name)
    if (path === root) throw workspaceError("unsafe_path", "file projection", "A change names the root directory.")
    try {
      const info = await lstat(path)
      if ((await realpath(dirname(path))) !== dirname(path) || info.isSymbolicLink()) {
        throw workspaceError("unsafe_path", "file projection", "A reviewed file is reached through a symlink.")
      }
      const mode = info.mode & 0o111
      if (info.isDirectory()) {
        result.set(name, `directory:${mode}`)
      } else if (info.isFile()) {
        await using file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
        const hash = createHash("sha256")
        for await (const chunk of file.createReadStream({ autoClose: false })) hash.update(chunk)
        result.set(name, `file:${mode}:${hash.digest("hex")}`)
      } else {
        throw workspaceError("unsafe_path", "file projection", "A reviewed path is not a regular file or directory.")
      }
    } catch (error) {
      if (!absent(error)) throw error
      result.set(name, "absent")
    }
  }
  return result
}

export async function reviewedPaths(client: AtomicClient, cwd: string, hashes: readonly string[]) {
  const paths = new Set<string>()
  for (const hash of hashes) {
    const change = await client.change({ cwd, hash })
    if (change.hash !== hash || change.hunks.length === 0) {
      throw workspaceError("invalid_response", "change", "Could not verify the reviewed change and its affected paths.")
    }
    for (const hunk of change.hunks) paths.add(hunk.path)
  }
  return [...paths].sort()
}
