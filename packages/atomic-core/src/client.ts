import { createAtomicCapabilityProbe } from "./capabilities"
import { type AtomicAgentOperations, createAgentOperations } from "./client-agent"
import { type AtomicIntentOperations, createIntentOperations } from "./client-intent"
import { type AtomicQueryOperations, createQueryOperations } from "./client-query"
import { type AtomicCallOptions, createAtomicRunner } from "./client-runner"
import { type AtomicSandboxOperations, createSandboxOperations } from "./client-sandbox"
import { type AtomicVaultOperations, createVaultOperations } from "./client-vault"
import { type AtomicVcsOperations, createVcsOperations } from "./client-vcs"
import { type AtomicWorkspaceCommands, createWorkspaceCommands, workspaceCommands } from "./client-workspace"
import { type AtomicCompatibility, type AtomicVersion, classifyAtomicVersion, parseAtomicVersion } from "./contracts"
import { contractsForAtomicVersion } from "./contracts/families"
import { AtomicError } from "./errors"
import type { AtomicSpawn } from "./process"

export type AtomicProcessBinding = {
  readonly executable: string
  readonly spawn: AtomicSpawn
  readonly environment: Readonly<Record<string, string>>
}

export type AtomicClient = AtomicVcsOperations &
  AtomicQueryOperations &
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
  binding: AtomicProcessBinding,
  call: AtomicCallOptions,
): Promise<AtomicVersion> {
  const run = createAtomicRunner(binding)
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

export function createAtomicClient(options: AtomicProcessBinding & { readonly version: AtomicVersion }): AtomicClient {
  const compatibility = classifyAtomicVersion(options.version)
  if (compatibility === "unsupported") {
    throw new AtomicError("version_unsupported", {
      operation: "version",
      sideEffectsPossible: false,
      message: `atomic ${options.version.text} is older than the supported 0.22.1`,
    })
  }
  const capabilities = createAtomicCapabilityProbe(options, options.version)
  const run = createAtomicRunner({ ...options, gate: compatibility === "degraded" ? capabilities.supports : undefined })
  const contracts = contractsForAtomicVersion(options.version)
  return {
    executable: options.executable,
    version: options.version,
    compatibility,
    supportsCapability: capabilities.supports,
    capabilityTable: capabilities.table,
    ...createVcsOperations(run, contracts),
    ...createQueryOperations(run, contracts),
    ...createVaultOperations(run, contracts),
    ...createIntentOperations(run, contracts),
    ...createAgentOperations(run, contracts),
    ...createSandboxOperations(options, contracts, capabilities.supports),
    [workspaceCommands]: createWorkspaceCommands(run, contracts, capabilities.supports),
  }
}
