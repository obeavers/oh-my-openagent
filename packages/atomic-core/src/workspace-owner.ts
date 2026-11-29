import { OWNER_FILE, readOwnerLiveness, writeOwnerMarker, type OwnerProbe } from "@oh-my-opencode/isolation-core/owner"
import { realpath } from "node:fs/promises"
import { join } from "node:path"
import * as z from "zod"
import type { AtomicClient } from "./client"
import { workspaceId, type AtomicWorkspaceDescriptor } from "./workspace-descriptor"
import {
  absent,
  digest,
  directory,
  matchesSandboxLayout,
  sandboxParent,
  workspaceError,
  workspaceRoots,
} from "./workspace-paths"
import { openWorkspaceStore, readWorkspaceFile } from "./workspace-store"

const SandboxMarker = z.object({ canonical: z.string(), view: z.string() })

export async function resolveAtomicWorkspaceCheckout(input: {
  readonly client: AtomicClient
  readonly home: string
  readonly checkout: string
  readonly sandboxRoot?: string
}): Promise<AtomicWorkspaceDescriptor | undefined> {
  const checkout = await realpath(input.checkout)
  let raw: string
  try {
    raw = await readWorkspaceFile(join(checkout, ".atomic-sandbox"))
  } catch (error) {
    if (absent(error)) {
      if (matchesSandboxLayout(checkout))
        throw workspaceError(
          "ownership_mismatch",
          "recording checkout",
          "The managed checkout lost its sandbox marker.",
        )
      return undefined
    }
    throw error
  }
  const marker = SandboxMarker.safeParse(JSON.parse(raw))
  if (!marker.success || !workspaceId.safeParse(marker.data.view).success) return undefined
  const repository = await realpath(marker.data.canonical)
  const home = await realpath(input.home)
  const parent = await sandboxParent(home, repository, input.sandboxRoot)
  if (checkout !== join(parent, digest(repository), marker.data.view, "tree")) {
    throw workspaceError("ownership_mismatch", "recording checkout", "The sandbox is not in its owned root.")
  }
  const store = await openWorkspaceStore(await workspaceRoots({ home, repository, sandboxRoot: input.sandboxRoot }))
  const descriptor = await store.load(marker.data.view)
  if (descriptor.phase !== "running" || descriptor.pending_adoption !== undefined) {
    throw workspaceError("ownership_mismatch", "recording checkout", "The workspace is not running.")
  }
  await verifiedSandbox(input.client, descriptor)
  if ((await workspaceMarkerHash(descriptor)) !== descriptor.owner_marker_hash) {
    throw workspaceError("ownership_mismatch", "recording checkout", "The owner marker does not match the descriptor.")
  }
  return descriptor
}

export async function markWorkspace(descriptor: AtomicWorkspaceDescriptor) {
  await writeOwnerMarker(descriptor.base_dir, descriptor.workspace_id, descriptor.owner)
  return digest(await readWorkspaceFile(join(descriptor.base_dir, OWNER_FILE)))
}

export async function workspaceOwner(descriptor: AtomicWorkspaceDescriptor, probe: OwnerProbe) {
  if (!(await directory(descriptor.base_dir))) {
    throw workspaceError("ownership_mismatch", "owner marker", "Missing workspace owner directory.")
  }
  const text = await readWorkspaceFile(join(descriptor.base_dir, OWNER_FILE))
  const marker = z.object({ id: z.string(), host: z.object({ pid: z.number() }) }).parse(JSON.parse(text))
  if (
    digest(text) !== descriptor.owner_marker_hash ||
    marker.id !== descriptor.workspace_id ||
    marker.host.pid !== descriptor.owner.host.pid
  ) {
    throw workspaceError("ownership_mismatch", "owner marker", "Marker does not match the descriptor.")
  }
  return readOwnerLiveness(descriptor.base_dir, probe)
}

export async function workspaceMarkerHash(descriptor: AtomicWorkspaceDescriptor): Promise<string> {
  if (!(await directory(descriptor.base_dir))) {
    throw workspaceError("ownership_mismatch", "owner marker", "Missing workspace owner directory.")
  }
  return digest(await readWorkspaceFile(join(descriptor.base_dir, OWNER_FILE)))
}

export async function verifiedSandbox(
  client: AtomicClient,
  descriptor: AtomicWorkspaceDescriptor,
  expectedView = descriptor.view,
) {
  if (!(await directory(descriptor.sandbox_dir))) {
    throw workspaceError("ownership_mismatch", "sandbox marker", "Workspace tree is absent.")
  }
  const marker = SandboxMarker.safeParse(
    JSON.parse(await readWorkspaceFile(join(descriptor.sandbox_dir, ".atomic-sandbox"))),
  )
  if (!marker.success || marker.data.view !== descriptor.view || marker.data.canonical !== descriptor.repository_root) {
    throw workspaceError(
      "ownership_mismatch",
      "sandbox marker",
      "Atomic sandbox is not assigned to this repository and view.",
    )
  }
  const data = await client.status({ cwd: descriptor.sandbox_dir })
  if ((await realpath(data.repository_root)) !== descriptor.sandbox_dir || data.view !== expectedView) {
    throw workspaceError(
      "ownership_mismatch",
      "sandbox status",
      "Atomic status does not identify the assigned sandbox.",
    )
  }
  return data
}
