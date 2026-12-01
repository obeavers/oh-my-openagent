import type { OmoAtomicBrokerTransport } from "@oh-my-opencode/omo-config-core"
import {
  AtomicError,
  atomicEnvironment,
  readAtomicVersion,
  resolveAtomicExecutable,
  spawnAtomicProcess,
  type AtomicProcessBinding,
  type AtomicSpawn,
  type AtomicVersion,
} from "@oh-my-opencode/atomic-core"
import type { AtomicTransportSelection } from "../protocol/wire-schema"
import { locateLibatomic, type LibatomicHost, type LibatomicLocation } from "./libatomic-loader"
import { locateReactorService, reactorEnvironment, type ReactorService } from "./reactor-transport"

export type AtomicTransportHost = LibatomicHost & {
  readonly platform: NodeJS.Platform
  readonly uid: number | undefined
}

export type AtomicTransportRequest = {
  readonly requested: OmoAtomicBrokerTransport
  readonly binding: AtomicProcessBinding
  readonly version: AtomicVersion
  readonly repository: string
  readonly host: AtomicTransportHost
}

export type AtomicTransportPrerequisite =
  | { readonly requested: "cli" }
  | { readonly requested: "reactor"; readonly service: ReactorService }
  | { readonly requested: "auto" | "napi"; readonly library: LibatomicLocation }

const TEXT_LIMIT = 500

export function currentTransportHost(): AtomicTransportHost {
  return {
    platform: process.platform,
    arch: process.arch,
    nodeApiVersion: Number(process.versions.napi),
    uid: process.getuid?.(),
  }
}

/** One line of at most 500 characters: the selection travels in the broker's ping, whose frame is small. */
export function boundedText(text: string): string {
  const line = text.trim().split("\n")[0] ?? ""
  return line.length <= TEXT_LIMIT ? line : `${line.slice(0, TEXT_LIMIT)}...`
}

export function describeFailure(error: unknown): string {
  if (!(error instanceof AtomicError)) return error instanceof Error ? error.message : String(error)
  return error.diagnostic === undefined ? error.code : `${error.code}: ${error.diagnostic}`
}

/** Looks for what the requested transport needs. Starts no service and loads no native code. */
export async function findTransportPrerequisite(request: AtomicTransportRequest): Promise<AtomicTransportPrerequisite> {
  switch (request.requested) {
    case "cli":
      return { requested: "cli" }
    case "reactor":
      return {
        requested: "reactor",
        service: await locateReactorService({
          service: reactorEnvironment(request.binding.environment),
          pathValue: request.binding.environment["PATH"] ?? request.binding.environment["Path"],
          cwd: request.repository,
          platform: request.host.platform,
          uid: request.host.uid,
        }),
      }
    case "auto":
    case "napi":
      return {
        requested: request.requested,
        library: await locateLibatomic({
          executable: request.binding.executable,
          version: request.version.text,
          host: request.host,
        }),
      }
    default: {
      const unreachable: never = request.requested
      return unreachable
    }
  }
}

/** What a broker would find for the requested transport. Doctor uses it when no broker is running. */
export async function inspectAtomicTransport(input: {
  readonly requested: OmoAtomicBrokerTransport
  readonly repository: string
  readonly binaryPath: string | undefined
  readonly environment: Readonly<Record<string, string | undefined>>
  readonly host?: AtomicTransportHost
  readonly spawn?: AtomicSpawn
}): Promise<AtomicTransportSelection> {
  const { requested, repository } = input
  if (requested === "cli") return { requested, active: "cli" }
  const fallback = (reason: string): AtomicTransportSelection =>
    requested === "auto"
      ? { requested: "auto", active: "cli" }
      : { requested, active: "cli", reason: boundedText(reason) }
  const host = input.host ?? currentTransportHost()
  const environment = atomicEnvironment(input.environment)
  const executable = await resolveAtomicExecutable({
    binaryPath: input.binaryPath,
    pathValue: environment["PATH"] ?? environment["Path"],
    cwd: repository,
    platform: host.platform,
  })
  if (executable === undefined) return fallback("the atomic executable was not found")
  const binding = { executable, environment, spawn: input.spawn ?? spawnAtomicProcess }
  let version: AtomicVersion
  try {
    version = await readAtomicVersion(binding, { cwd: repository })
  } catch (error) {
    if (error instanceof AtomicError) return fallback(`atomic --version failed: ${describeFailure(error)}`)
    throw error
  }
  const found = await findTransportPrerequisite({ requested, binding, version, repository, host })
  switch (found.requested) {
    case "cli":
      return { requested: "cli", active: "cli" }
    case "reactor":
      return found.service.kind === "found"
        ? { requested: "reactor", active: "reactor", detail: boundedText(found.service.detail) }
        : fallback(found.service.reason)
    case "auto":
    case "napi":
      return found.library.kind === "found"
        ? { requested: found.requested, active: "napi", detail: boundedText(found.library.library) }
        : fallback(found.library.reason)
    default: {
      const unreachable: never = found
      return unreachable
    }
  }
}
