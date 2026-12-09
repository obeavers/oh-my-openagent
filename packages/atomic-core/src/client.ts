import { createAtomicCapabilityProbe } from "./capabilities"
import { type AtomicAgentOperations, createAgentOperations } from "./client-agent"
import { type AtomicGitOperations, createGitOperations } from "./client-git-bridge"
import { type AtomicIntentOperations, createIntentOperations } from "./client-intent"
import { type AtomicOpOperations, createOpOperations } from "./client-op"
import { type AtomicQueryOperations, createQueryOperations } from "./client-query"
import { type AtomicReviewOperations, createReviewOperations } from "./client-review"
import { type AtomicCallOptions, createAtomicRunner } from "./client-runner"
import { type AtomicSandboxOperations, createSandboxOperations } from "./client-sandbox"
import { type AtomicVaultOperations, createVaultOperations } from "./client-vault"
import { type AtomicVcsOperations, createVcsOperations } from "./client-vcs"
import { type AtomicWorkspaceCommands, createWorkspaceCommands, workspaceCommands } from "./client-workspace"
import { type AtomicCompatibility, type AtomicVersion, classifyAtomicVersion, parseAtomicVersion } from "./contracts"
import { contractsForAtomicVersion } from "./contracts/families"
import { AtomicError } from "./errors"
import { createCliTransport, type AtomicProcessBinding, type AtomicTransport } from "./transport"
export type { AtomicProcessBinding } from "./transport"
export type AtomicClient = AtomicVcsOperations &
  AtomicGitOperations &
  AtomicOpOperations &
  AtomicQueryOperations &
  AtomicReviewOperations &
  AtomicVaultOperations &
  AtomicIntentOperations &
  AtomicSandboxOperations &
  AtomicAgentOperations & {
    readonly [workspaceCommands]: AtomicWorkspaceCommands
    readonly executable: string
    readonly version: AtomicVersion
    readonly compatibility: Exclude<AtomicCompatibility, "unsupported">
    readonly supportsCapability: ReturnType<typeof createAtomicCapabilityProbe>["supports"]
    readonly capabilityTable: ReturnType<typeof createAtomicCapabilityProbe>["table"]
  }

export async function readAtomicVersion(
  binding: AtomicTransport | AtomicProcessBinding,
  call: AtomicCallOptions,
): Promise<AtomicVersion> {
  const run = createAtomicRunner({ transport: "kind" in binding ? binding : createCliTransport(binding) })
  const stdout = await run({ operation: "version", args: ["--version"], mutation: false }, call)
  const version = parseAtomicVersion(stdout)
  if (version === undefined) {
    throw new AtomicError("invalid_response", {
      operation: "version",
      sideEffectsPossible: false,
      message: "atomic --version did not print 'atomic <major>.<minor>.<patch>'",
      diagnostic: stdout,
    })
  }
  return version
}

/**
 * Commands go through `transport` (the CLI over this binding unless one is given). Capability probes and the
 * remote sandbox grant need their own working directory or environment, so they spawn through the binding itself.
 */
export function createAtomicClient(
  options: AtomicProcessBinding & { readonly version: AtomicVersion; readonly transport?: AtomicTransport },
): AtomicClient {
  const compatibility = classifyAtomicVersion(options.version)
  if (compatibility === "unsupported") {
    throw new AtomicError("version_unsupported", {
      operation: "version",
      sideEffectsPossible: false,
      message: `atomic ${options.version.text} is older than the supported 0.22.1`,
    })
  }
  const transport = options.transport ?? createCliTransport(options)
  const capabilities = createAtomicCapabilityProbe(options, options.version)
  const run = createAtomicRunner({ transport, gate: compatibility === "degraded" ? capabilities.supports : undefined })
  const contracts = contractsForAtomicVersion(options.version)
  return {
    executable: options.executable,
    version: options.version,
    compatibility,
    supportsCapability: capabilities.supports,
    capabilityTable: capabilities.table,
    ...createVcsOperations(run, contracts),
    ...createGitOperations(run),
    ...createOpOperations(run),
    ...createQueryOperations(run, contracts, capabilities.supports),
    ...createReviewOperations(run, contracts, options.version),
    ...createVaultOperations(run, contracts),
    ...createIntentOperations(run, contracts),
    ...createAgentOperations(run, contracts),
    ...createSandboxOperations({ binding: options, transport }, contracts, capabilities.supports),
    [workspaceCommands]: createWorkspaceCommands(run, contracts, capabilities.supports),
  }
}
