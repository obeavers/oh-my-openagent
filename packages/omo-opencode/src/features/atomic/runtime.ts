import {
  AtomicError,
  atomicRecordingJournalPath,
  checkAtomicRecordingHealth,
  createAtomicContextService,
  createAtomicOperations,
  createIntentKickoff,
  intentKickoffReceipts,
  createAtomicWorkspaceService,
  probeAtomic,
  openAtomicRecordingJournal,
  resolveAtomicWorkspaceForCwd,
  spawnAtomicProcess,
  type AtomicErrorCode,
  type AtomicContextScope,
  type AtomicContextService,
  type AtomicProbe,
  type AtomicProbeOptions,
  type AtomicWorkspaceDescriptor,
  type AtomicWorkspaceService,
} from "@oh-my-opencode/atomic-core"
import { homedir } from "node:os"
import {
  OmoAtomicSettingsSchema,
  type OmoAtomicSettings,
  type OmoAtomicSettingsLayer,
} from "@oh-my-opencode/omo-config-core"
import { log } from "../../shared/logger"
import { readIntentAssignment, saveIntentAssignment } from "./session-state"
import type { PluginContext } from "../../plugin/types"
import { findInstalledOpenCodeRecorder, openCodeRecordingOwner } from "./recorder-inventory"

const ENV_KEYS = [
  "HOME",
  "USERPROFILE",
  "PATH",
  "Path",
  "LANG",
  "LC_ALL",
  "TMPDIR",
  "TEMP",
  "TMP",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_CACHE_HOME",
  "XDG_STATE_HOME",
  "ATOMIC_DAEMON_SOCKET",
] as const

export type ActiveAtomicRuntime = {
  readonly kind: "active"
  readonly ready: Extract<AtomicProbe, { kind: "ready" }>
  readonly settings: OmoAtomicSettings
  readonly context: AtomicContextService
  readonly scope: (
    cwd: string,
    signal?: AbortSignal,
  ) => Promise<AtomicContextScope & { workspace?: AtomicWorkspaceDescriptor }>
  readonly workspaceService: () => Promise<AtomicWorkspaceService>
  readonly workspaceActive: boolean
  readonly recordingJournal: () => ReturnType<typeof openAtomicRecordingJournal>
  readonly bindParentRecorder?: (
    settle: (scope: { sessionId: string; cwd: string; untracked: readonly string[] }) => Promise<boolean>,
    flush: (sessionId: string) => Promise<boolean>,
  ) => void
  readonly recordingHealth: (key: string, check: (sessionId: string, cwd: string) => Promise<boolean>) => void
  readonly teamIsolation: boolean
  readonly leaseSeconds: number
  readonly isSandbox: boolean
  readonly checkoutRoot: string
  readonly recordingOwner: (
    client: PluginContext["client"],
    cwd: string,
  ) => Promise<ReturnType<typeof openCodeRecordingOwner>>
  readonly kickoffIntent?: (
    sessionId: string,
    title: string,
    directory: string,
    host: PluginContext["client"],
    linkVaultGoal?: boolean,
  ) => Promise<string | undefined>
  readonly sessionOperations: (sessionId: string) => Promise<ReturnType<typeof createAtomicOperations>>
  readonly mutationRefusal: AtomicErrorCode | undefined
  readonly displaceGit: boolean
  readonly saveIntent: (sessionId: string, intentId: string) => Promise<void>
  readonly forgetSession: (sessionId: string) => void
}

export type OpenCodeAtomicRuntime =
  ActiveAtomicRuntime | { readonly kind: "uninitialized"; readonly error: AtomicError }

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
  cwd: string,
  layer: OmoAtomicSettingsLayer | undefined,
  recordingHookEnabled = true,
): Promise<OpenCodeAtomicRuntime | undefined> {
  if (layer?.enabled !== true) return undefined
  const settings = OmoAtomicSettingsSchema.parse(layer)
  const ready = await probeAtomic({
    cwd,
    policy: { authorized: true, settings },
    ...atomicProcessOptions(),
  })
  if (ready.kind !== "ready") {
    if (ready.kind !== "unavailable") return undefined
    log("[atomic] OpenCode capability unavailable", { code: ready.error.code })
    return ready.error.code === "not_repository" ? { kind: "uninitialized" as const, error: ready.error } : undefined
  }
  const { client } = ready
  const home = homedir()
  const binding = await resolveAtomicWorkspaceForCwd({ home, cwd, client })
  if (binding.kind === "not_registered" && binding.sandbox) return undefined
  const repositoryRoot = binding.kind === "registered" ? binding.descriptor.repository_root : ready.repositoryRoot
  const context = createAtomicContextService({
    client,
    policy: settings.context,
    warn: ({ sessionId, code }) => log("[atomic] vault context unavailable", { sessionId, code }),
    onCache: (result) => log("[atomic] context cache", { result }),
  })
  const kickoff = createIntentKickoff(
    client,
    (sessionId, code) => log("[atomic] intent kickoff skipped", { sessionId, code }),
    intentKickoffReceipts("opencode", repositoryRoot),
  )
  const operations = new Map<string, Promise<ReturnType<typeof createAtomicOperations>>>()
  let service: Promise<AtomicWorkspaceService> | undefined
  let journal: ReturnType<typeof openAtomicRecordingJournal> | undefined
  const recordingJournal = () => (journal ??= openAtomicRecordingJournal(atomicRecordingJournalPath("opencode")))
  const recordingHealth = new Map<string, (sessionId: string, cwd: string) => Promise<boolean>>()
  let settleParent: Parameters<NonNullable<ActiveAtomicRuntime["bindParentRecorder"]>>[0] | undefined
  let flushParent: ((sessionId: string) => Promise<boolean>) | undefined
  const workspaceService = () =>
    (service ??= createAtomicWorkspaceService({
      authorization: { ...ready, repositoryRoot },
      isolation: settings.isolation,
      home,
      sandboxRoot: settings.isolation.sandbox_root,
      timeoutMs: settings.isolation.timeout_ms,
      flushParent: async (sessionId) => flushParent?.(sessionId) ?? false,
      settleParent: async (scope) => settleParent?.(scope) ?? false,
      recorderHealthy: async ({ cwd, sessionId, workspaceId }) => {
        if (!settings.recording.enabled || !recordingHookEnabled) return false
        const scope = { cwd, agent: "opencode", sessionId, view: workspaceId } as const
        const check = recordingHealth.get(sessionId) ?? recordingHealth.get(repositoryRoot)
        if (
          !(check === undefined || workspaceId !== undefined
            ? await checkAtomicRecordingHealth(client, scope)
            : await check(sessionId, cwd))
        )
          return false
        return !(await recordingJournal())
          .entries(repositoryRoot)
          .some((entry) =>
            workspaceId === undefined
              ? entry.session.sessionId === sessionId && entry.state === "in_flight" && !entry.dispatchingHere
              : entry.session.checkout === cwd,
          )
      },
      invalidateContext: context.invalidate,
      warn: (message) => log("[atomic] OpenCode workspace", { message }),
    }))

  async function scope(directory: string, signal?: AbortSignal) {
    const resolved = await resolveAtomicWorkspaceForCwd({ home, cwd: directory, client })
    if (resolved.kind === "registered" && resolved.descriptor.repository_root === repositoryRoot) {
      return {
        cwd: directory,
        repository: repositoryRoot,
        view: resolved.status.view,
        state: resolved.status.state,
        needsReindex: resolved.status.needs_reindex,
        workspace: resolved.descriptor,
      }
    }
    if (resolved.kind === "registered" || resolved.sandbox) {
      throw new AtomicError("ownership_mismatch", { operation: "workspace binding", sideEffectsPossible: false })
    }
    const status = await client.status({ cwd: directory, signal })
    if (status.repository_root !== repositoryRoot) {
      throw new AtomicError("ownership_mismatch", { operation: "repository binding", sideEffectsPossible: false })
    }
    return {
      cwd: directory,
      repository: repositoryRoot,
      view: status.view,
      state: status.state,
      needsReindex: status.needs_reindex,
    }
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
    ? process.platform === "win32"
      ? "unsupported_platform"
      : "version_unsupported"
    : ready.identity === "missing"
      ? "identity_missing"
      : undefined

  const isolation = readTeamIsolation(settings)
  return {
    kind: "active" as const,
    ready: { ...ready, repositoryRoot },
    settings,
    context,
    scope,
    sessionOperations,
    ...(mutationRefusal === undefined
      ? {
          kickoffIntent: async (
            sessionId: string,
            title: string,
            directory: string,
            host: PluginContext["client"],
            linkVaultGoal = false,
          ) => {
            const info = await host.session.get({ path: { id: sessionId }, signal: AbortSignal.timeout(2000) }).then(
              (result) => result.data,
              () => undefined,
            )
            if (!info || info.directory !== directory) return undefined
            if (binding.kind === "registered") return binding.descriptor.work_item
            if (info.parentID) return readIntentAssignment(repositoryRoot, info.parentID)
            return kickoff.start(sessionId, title, async () => ({
              operations: await sessionOperations(sessionId),
              scope: await scope(directory),
              linkVaultGoal,
              save: (id) => saveIntentAssignment(repositoryRoot, sessionId, id),
            }))
          },
        }
      : {}),
    mutationRefusal,
    workspaceService,
    recordingJournal,
    bindParentRecorder: (settle, flush) => {
      settleParent = settle
      flushParent = flush
    },
    recordingHealth: (key, check) => {
      recordingHealth.set(key, check)
    },
    leaseSeconds: isolation.leaseSeconds,
    isSandbox: binding.kind === "registered",
    checkoutRoot: binding.kind === "registered" ? binding.descriptor.sandbox_dir : repositoryRoot,
    teamIsolation: isolation.enabled,
    workspaceActive:
      isolation.enabled && settings.recording.enabled && recordingHookEnabled && mutationRefusal === undefined,
    async recordingOwner(hostClient, directory) {
      const host = await hostClient.config
        .get({
          query: { directory },
          signal: AbortSignal.timeout(1000),
        })
        .catch(() => undefined)
      return openCodeRecordingOwner({
        preference: settings.recording.owner,
        registered: host?.data === undefined ? undefined : (host.data.plugin ?? []),
        installed: ready.hookInstalledAgents,
        installedFiles: findInstalledOpenCodeRecorder(directory),
      })
    },
    displaceGit: mutationRefusal === undefined && settings.displacement.git_master,
    saveIntent: (sessionId: string, intentId: string) => saveIntentAssignment(repositoryRoot, sessionId, intentId),
    forgetSession: (sessionId: string) => {
      context.forgetSession(sessionId)
      operations.delete(sessionId)
      kickoff.forget(sessionId)
    },
  }
}

function readTeamIsolation(
  settings: OmoAtomicSettings & {
    readonly isolation?: { readonly enabled?: boolean; readonly teams?: boolean; readonly lease_seconds?: number }
  },
) {
  return {
    enabled: settings.isolation?.enabled !== false && settings.isolation?.teams !== false,
    leaseSeconds: settings.isolation?.lease_seconds ?? 86_400,
  }
}
