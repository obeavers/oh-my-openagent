import type { ResolvedOmoAtomicPolicy } from "@oh-my-opencode/omo-config-core"

import { type AtomicClient, createAtomicClient, readAtomicVersion } from "./client"
import { type AtomicCallOptions, createAtomicRunner } from "./client-runner"
import type { AtomicStatus, AtomicVersion } from "./contracts"
import { AtomicError, type AtomicErrorCode } from "./errors"
import { resolveAtomicExecutable } from "./executable"
import { createCliTransport, type AtomicTransport } from "./transport"
import type { AtomicSpawn } from "./process"

export type AtomicCapabilities = {
  /** Platform admission only. The client checks individual capabilities on unpinned versions. */
  readonly mutations: boolean
  /** Platform admission only. The client checks individual hook verbs on unpinned versions. */
  readonly recording: boolean
}

export type AtomicReadyProbe = {
  readonly kind: "ready"
  readonly client: AtomicClient
  readonly executable: string
  readonly version: AtomicVersion
  readonly compatibility: AtomicClient["compatibility"]
  readonly repositoryRoot: string
  readonly currentView: string
  readonly identity: "present" | "missing"
  readonly capabilities: AtomicCapabilities
  /** Agents whose Atomic-installed hooks are present; the recording owner decision reads this. */
  readonly hookInstalledAgents: readonly string[]
}

export type AtomicProbe =
  | { readonly kind: "disabled" }
  | { readonly kind: "unauthorized" }
  | AtomicReadyProbe
  | { readonly kind: "unavailable"; readonly error: AtomicError }

export type AtomicProbeOptions = {
  readonly cwd: string
  readonly policy: Pick<ResolvedOmoAtomicPolicy, "settings" | "authorized">
  readonly signal?: AbortSignal
  readonly spawn: AtomicSpawn
  /** The complete environment for Atomic subprocesses; PATH is read from it, never from the host process. */
  readonly environment: Readonly<Record<string, string>>
  readonly platform: NodeJS.Platform
}

export type AtomicProbeSnapshot = Omit<AtomicReadyProbe, "kind" | "client" | "currentView">
/** The process side of a client that is rebuilt from a broker snapshot or probed over a given transport. */
export type AtomicProbeBackend = Pick<AtomicProbeOptions, "spawn" | "environment"> & {
  readonly transport: AtomicTransport
}
export function readyProbeFromSnapshot(
  snapshot: AtomicProbeSnapshot,
  currentView: string,
  backend: AtomicProbeBackend,
): AtomicReadyProbe {
  return { ...snapshot, kind: "ready", currentView, client: createAtomicClient({ ...snapshot, ...backend }) }
}
const CURRENT_IDENTITY = /^Current identity: \S/m

async function readIdentity(transport: AtomicTransport, call: AtomicCallOptions) {
  const run = createAtomicRunner({ transport })
  const stdout = await run({ operation: "identity whoami", args: ["identity", "whoami"], mutation: false }, call)
  return CURRENT_IDENTITY.test(stdout) ? "present" : "missing"
}

async function atomicBinding(options: AtomicProbeOptions) {
  const executable = await resolveAtomicExecutable({
    binaryPath: options.policy.settings.binary_path,
    pathValue: options.environment["PATH"] ?? options.environment["Path"],
    cwd: options.cwd,
    platform: options.platform,
  })
  if (executable === undefined) {
    throw new AtomicError("binary_missing", { operation: "probe", sideEffectsPossible: false })
  }
  return { executable, spawn: options.spawn, environment: options.environment }
}

/** Connect without requiring a repository; used by explicit Git adoption. */
export async function connectAtomic(options: AtomicProbeOptions) {
  const binding = await atomicBinding(options)
  const call = { cwd: options.cwd, signal: options.signal }
  const version = await readAtomicVersion(binding, call)
  return { binding, call, client: createAtomicClient({ ...binding, version }) }
}

async function probeReady(options: AtomicProbeOptions): Promise<AtomicReadyProbe> {
  const binding = await atomicBinding(options)
  return probeAtomicTransport({ ...options, executable: binding.executable, transport: createCliTransport(binding) })
}
export async function probeAtomicTransport(
  options: Pick<AtomicProbeOptions, "cwd" | "signal" | "platform"> &
    AtomicProbeBackend & {
      executable: string
      readonly version?: AtomicVersion
      readonly status?: AtomicStatus
      readonly onStatus?: (status: AtomicStatus) => void
    },
): Promise<AtomicReadyProbe> {
  const { executable, transport, spawn, environment } = options
  const call = { cwd: options.cwd, signal: options.signal }
  const version = options.version ?? (await readAtomicVersion(transport, call))
  const client = createAtomicClient({ executable, spawn, environment, transport, version })
  let status = options.status
  if (status === undefined) {
    status = await client.status(call)
    options.onStatus?.(status)
  }
  const identity = await readIdentity(transport, call)
  const agents = await client.agentStatus(call)
  // Windows stays read-only until upstream Atomic verifies Windows hook, lock, and daemon mutation parity.
  const platformAllowsWrites = options.platform !== "win32"

  return {
    kind: "ready",
    client,
    executable: client.executable,
    version: client.version,
    compatibility: client.compatibility,
    repositoryRoot: status.repository_root,
    currentView: status.view,
    identity,
    capabilities: { mutations: platformAllowsWrites, recording: platformAllowsWrites },
    hookInstalledAgents: agents.agents.filter((agent) => agent.hooks_installed).map((agent) => agent.name),
  }
}

export type AtomicMutationRefusal = Extract<
  AtomicErrorCode,
  "unsupported_platform" | "version_unsupported" | "identity_missing"
>

/** The error code a mutation would raise on this probe, or undefined when mutations are allowed. */
export function atomicMutationRefusal(
  ready: Pick<AtomicReadyProbe, "capabilities" | "identity">,
  platform: NodeJS.Platform,
): AtomicMutationRefusal | undefined {
  if (!ready.capabilities.mutations) return platform === "win32" ? "unsupported_platform" : "version_unsupported"
  return ready.identity === "missing" ? "identity_missing" : undefined
}

/** Never spawns Atomic unless a user-scoped layer enabled it. Integration failures become `unavailable`. */
export async function probeAtomic(options: AtomicProbeOptions): Promise<AtomicProbe> {
  if (!options.policy.settings.enabled) return { kind: "disabled" }
  if (!options.policy.authorized) return { kind: "unauthorized" }
  try {
    return await probeReady(options)
  } catch (error) {
    if (error instanceof AtomicError) return { kind: "unavailable", error }
    throw error
  }
}
