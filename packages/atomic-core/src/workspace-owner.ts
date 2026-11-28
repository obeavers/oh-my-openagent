import { OWNER_FILE, readOwnerLiveness, writeOwnerMarker, type OwnerProbe } from "@oh-my-opencode/isolation-core/owner"
import { realpath } from "node:fs/promises"
import { join } from "node:path"
import * as z from "zod"
import type { AtomicClient } from "./client"
import type { AtomicWorkspaceDescriptor } from "./workspace-descriptor"
import { digest, directory, workspaceError } from "./workspace-paths"
import { readWorkspaceFile } from "./workspace-store"

const SandboxMarker = z.object({ canonical: z.string(), view: z.string() })

export async function markWorkspace(descriptor: AtomicWorkspaceDescriptor) {
  await writeOwnerMarker(descriptor.base_dir, descriptor.workspace_id, descriptor.owner)
  return digest(await readWorkspaceFile(join(descriptor.base_dir, OWNER_FILE)))
}

export async function workspaceOwner(descriptor: AtomicWorkspaceDescriptor, probe: OwnerProbe) {
  if (!await directory(descriptor.base_dir)) {
    throw workspaceError("ownership_mismatch", "owner marker", "Missing workspace owner directory.")
  }
  const text = await readWorkspaceFile(join(descriptor.base_dir, OWNER_FILE))
  const marker = z.object({ id: z.string(), host: z.object({ pid: z.number() }) }).parse(JSON.parse(text))
  if (digest(text) !== descriptor.owner_marker_hash ||
      marker.id !== descriptor.workspace_id || marker.host.pid !== descriptor.owner.host.pid) {
    throw workspaceError("ownership_mismatch", "owner marker", "Marker does not match the descriptor.")
  }
  return readOwnerLiveness(descriptor.base_dir, probe)
}

export async function verifiedSandbox(
  client: AtomicClient, descriptor: AtomicWorkspaceDescriptor, expectedView = descriptor.view,
) {
  if (!await directory(descriptor.sandbox_dir)) {
    throw workspaceError("ownership_mismatch", "sandbox marker", "Workspace tree is absent.")
  }
  const marker = SandboxMarker.safeParse(JSON.parse(await readWorkspaceFile(join(descriptor.sandbox_dir, ".atomic-sandbox"))))
  if (!marker.success || marker.data.view !== descriptor.view || marker.data.canonical !== descriptor.repository_root) {
    throw workspaceError("ownership_mismatch", "sandbox marker", "Atomic sandbox is not assigned to this repository and view.")
  }
  const data = await client.status({ cwd: descriptor.sandbox_dir })
  if (await realpath(data.repository_root) !== descriptor.sandbox_dir || data.view !== expectedView) {
    throw workspaceError("ownership_mismatch", "sandbox status", "Atomic status does not identify the assigned sandbox.")
  }
  return data
}
