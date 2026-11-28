import {
  AtomicError,
  createAtomicContextService,
  createAtomicOperations,
  probeAtomic,
  spawnAtomicProcess,
  type AtomicErrorCode,
  type AtomicContextScope,
  type AtomicContextService,
  type AtomicProbe,
  type AtomicProbeOptions,
} from "@oh-my-opencode/atomic-core"
import { OmoAtomicSettingsSchema, type OmoAtomicSettings, type OmoAtomicSettingsLayer } from "@oh-my-opencode/omo-config-core"
import { log } from "../../shared/logger"
import { readIntentAssignment, saveIntentAssignment } from "./session-state"

const ENV_KEYS = [
  "HOME", "USERPROFILE", "PATH", "Path", "LANG", "LC_ALL", "TMPDIR", "TEMP", "TMP",
  "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME",
] as const

export type ActiveAtomicRuntime = {
  readonly kind: "active"
  readonly ready: Extract<AtomicProbe, { kind: "ready" }>
  readonly settings: OmoAtomicSettings
  readonly context: AtomicContextService
  readonly scope: (cwd: string, signal?: AbortSignal) => Promise<AtomicContextScope>
  readonly sessionOperations: (sessionId: string) => Promise<ReturnType<typeof createAtomicOperations>>
  readonly mutationRefusal: AtomicErrorCode | undefined
  readonly displaceGit: boolean
  readonly saveIntent: (sessionId: string, intentId: string) => Promise<void>
  readonly forgetSession: (sessionId: string) => void
}

export type OpenCodeAtomicRuntime = ActiveAtomicRuntime | { readonly kind: "uninitialized"; readonly error: AtomicError }

export function atomicProcessOptions(): Pick<AtomicProbeOptions, "environment" | "platform" | "spawn"> {
  const environment: Record<string, string> = {}
  for (const key of ENV_KEYS) {
    const value = process.env[key]
    if (value !== undefined) environment[key] = value
  }
  return { environment, platform: process.platform, spawn: spawnAtomicProcess }
}

/** `layer` is read only from the post-authorization plugin config. */
export async function createOpenCodeAtomicRuntime(
  cwd: string, layer: OmoAtomicSettingsLayer | undefined,
): Promise<OpenCodeAtomicRuntime | undefined> {
  if (layer?.enabled !== true) return undefined
  const settings = OmoAtomicSettingsSchema.parse(layer)
  const ready = await probeAtomic({
    cwd, policy: { authorized: true, settings }, ...atomicProcessOptions(),
  })
  if (ready.kind !== "ready") {
    if (ready.kind !== "unavailable") return undefined
    log("[atomic] OpenCode capability unavailable", { code: ready.error.code })
    return ready.error.code === "not_repository" ? { kind: "uninitialized" as const, error: ready.error } : undefined
  }
  const { client, repositoryRoot } = ready
  const context = createAtomicContextService({
    client,
    policy: settings.context,
    warn: ({ sessionId, code }) => log("[atomic] vault context unavailable", { sessionId, code }),
  })
  const operations = new Map<string, Promise<ReturnType<typeof createAtomicOperations>>>()

  async function scope(directory: string, signal?: AbortSignal) {
    const status = await client.status({ cwd: directory, signal })
    if (status.repository_root !== repositoryRoot) {
      throw new AtomicError("ownership_mismatch", { operation: "repository binding", sideEffectsPossible: false })
    }
    return { cwd: directory, repository: repositoryRoot, view: status.view, needsReindex: status.needs_reindex }
  }

  function sessionOperations(sessionId: string) {
    let entry = operations.get(sessionId)
    if (entry === undefined) {
      entry = readIntentAssignment(repositoryRoot, sessionId).then((assignedIntentId) =>
        createAtomicOperations({ client, context, sessionId, assignedIntentId }),
      )
      operations.set(sessionId, entry)
    }
    return entry
  }

  const mutationRefusal: AtomicErrorCode | undefined = !ready.capabilities.mutations
    ? process.platform === "win32" ? "unsupported_platform" : "version_unsupported"
    : ready.identity === "missing" ? "identity_missing" : undefined

  return {
    kind: "active" as const, ready, settings, context, scope, sessionOperations, mutationRefusal,
    displaceGit: mutationRefusal === undefined && settings.displacement.git_master,
    saveIntent: (sessionId: string, intentId: string) => saveIntentAssignment(repositoryRoot, sessionId, intentId),
    forgetSession: (sessionId: string) => {
      context.forgetSession(sessionId)
      operations.delete(sessionId)
    },
  }
}
