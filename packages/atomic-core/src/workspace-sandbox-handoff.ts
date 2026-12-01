import { isAbsolute, join } from "node:path"
import type { OmoAtomicSettings } from "@oh-my-opencode/omo-config-core"
import type { AtomicClient } from "./client"
import type { AtomicWorkspaceDescriptor } from "./workspace-descriptor"
import { workspaceError } from "./workspace-paths"

export type AtomicWorkspaceHandoffRequest =
  { readonly kind: "remote"; readonly agentDid?: string } | { readonly kind: "oci" }

/**
 * Selects the configured sandbox handoff mode when explicitly opted in via user config.
 * Refuses ambiguous configuration where both remote and OCI handoffs are enabled together.
 */
export function configuredSandboxHandoff(
  isolation: OmoAtomicSettings["isolation"] | undefined,
  options?: { readonly agentDid?: string },
): AtomicWorkspaceHandoffRequest | undefined {
  if (!isolation?.enabled) return undefined
  const remote = isolation.remote?.enabled === true
  const oci = isolation.oci?.enabled === true
  if (remote && oci) {
    throw workspaceError(
      "invalid_input",
      "sandbox handoff",
      "Enable either atomic.isolation.remote or atomic.isolation.oci, not both.",
    )
  }
  if (remote) {
    return options?.agentDid ? { kind: "remote", agentDid: options.agentDid } : { kind: "remote" }
  }
  if (oci) return { kind: "oci" }
  return undefined
}

export async function prepareSandboxHandoff(
  client: AtomicClient,
  isolation: OmoAtomicSettings["isolation"] | undefined,
  request: AtomicWorkspaceHandoffRequest | undefined,
) {
  if (!isolation?.enabled || request === undefined) return
  switch (request.kind) {
    case "remote": {
      const { enabled, ttl_seconds, capabilities } = isolation.remote
      if (!enabled) return
      await client.requireSandboxCapability("remote_sandbox")
      return async (workspace: AtomicWorkspaceDescriptor) => ({
        kind: "remote" as const,
        pointer: await client.sandboxOpen({
          cwd: workspace.repository_root,
          view: workspace.view,
          actingAs: request.agentDid,
          ttlSeconds: Math.min(ttl_seconds, workspace.lease_seconds),
          capabilities,
        }),
      })
    }
    case "oci": {
      const { enabled, out_dir } = isolation.oci
      if (!enabled) return
      if (out_dir === undefined || !isAbsolute(out_dir)) {
        throw workspaceError("invalid_input", "sandbox stage", "Set an absolute atomic.isolation.oci.out_dir.")
      }
      await client.requireSandboxCapability("oci_stage")
      return async (workspace: AtomicWorkspaceDescriptor) => ({
        kind: "oci" as const,
        layout: await client.sandboxStage({
          cwd: workspace.repository_root,
          view: workspace.view,
          base: workspace.source_view,
          outDir: join(out_dir, workspace.workspace_id),
        }),
      })
    }
  }
}
