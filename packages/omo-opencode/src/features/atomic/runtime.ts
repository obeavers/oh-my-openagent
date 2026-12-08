import { connectAtomicBackend, type AtomicBackend } from "@oh-my-opencode/atomic-broker"
import { fileURLToPath } from "node:url"
import {
  AtomicError,
  atomicMutationRefusal,
  atomicRecordingJournalPath,
  atomicEnvironment,
  inspectAtomicRecordingJournal,
  openAtomicRecordingJournal,
  createAtomicOperations,
  createGitDisplacementGate,
  createIntentKickoff,
  intentKickoffReceipts,
  createAtomicWorkspaceService,
  openAtomicOpLedger,
  resolveAtomicWorkspaceForCwd,
  spawnAtomicProcess,
  type AtomicErrorCode,
  type AtomicContextScope,
  type AtomicContextService,
  type AtomicProbe,
  type AtomicProbeOptions,
  type AtomicRecordingPort,
  type AtomicWorkspaceDescriptor,
  type AtomicWorkspaceService,
} from "@oh-my-opencode/atomic-core"
import { existsSync } from "node:fs"
import { realpath } from "node:fs/promises"
import { homedir } from "node:os"
import { join, resolve } from "node:path"
import {
  OmoAtomicSettingsSchema,
  resolveOmoProfileName,
  type OmoAtomicSettings,
  type OmoAtomicSettingsLayer,
} from "@oh-my-opencode/omo-config-core"
import { log } from "../../shared/logger"
import { opLedgerDirectory, readIntentAssignment, saveIntentAssignment } from "./session-state"
import type { PluginContext } from "../../plugin/types"
import { findInstalledOpenCodeRecorder, openCodeRecordingOwner } from "./recorder-inventory"

export type ActiveAtomicRuntime = {
  readonly kind: "active"
  readonly ready: Extract<AtomicProbe, { kind: "ready" }>
  readonly settings: OmoAtomicSettings
  readonly context: AtomicContextService
  readonly scope: (
    cwd: string,
    signal?: AbortSignal,
  ) => Promise<AtomicContextScope & { clean: boolean; workspace?: AtomicWorkspaceDescriptor }>
  readonly workspaceService: () => Promise<AtomicWorkspaceService>
  readonly disposeWorkspaceService?: () => Promise<void>
  readonly workspaceActive: boolean
  readonly backend: AtomicBackend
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
  const environment = atomicEnvironment(process.env)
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
  const profile = resolveOmoProfileName()
  const daemon = import.meta.url.endsWith(".ts")
    ? import.meta.resolve("@oh-my-opencode/atomic-broker/cli")
    : new URL("./atomic-broker.js", import.meta.url)
  const connection = await connectAtomicBackend({
    brokerDirectory: process.env.OMO_ATOMIC_BROKER_DIR,
    localJournal: () => openAtomicRecordingJournal(atomicRecordingJournalPath("opencode")),
    daemon: {
      executable: process.execPath,
      args: [fileURLToPath(daemon), "daemon", ...(profile ? [`--profile=${profile}`] : [])],
    },
    daemonEnvironment: process.env,
    profile,
    cwd,
    policy: { authorized: true, settings },
    ...atomicProcessOptions(),
  }).catch((error: unknown) => {
    log("[atomic] OpenCode connection unavailable", {
      code: error instanceof AtomicError ? error.code : "broker_unavailable",
    })
    return undefined
  })
  if (!connection) return
  const backend = connection
  const ready = backend.probe
  if (ready.kind !== "ready") {
    await backend.close({ timeoutMs: 0 })
    if (ready.kind !== "unavailable") return undefined
    log("[atomic] OpenCode capability unavailable", { code: ready.error.code })
    return ready.error.code === "not_repository" ? { kind: "uninitialized" as const, error: ready.error } : undefined
  }
  const { client } = ready
  const home = homedir()
  const binding = await resolveAtomicWorkspaceForCwd({
    home,
    cwd,
    sandboxRoot: settings.isolation.sandbox_root,
    client,
  })
  if (binding.kind === "not_registered" && binding.sandbox) {
    await backend.close({ timeoutMs: 0 })
    return undefined
  }
  const repositoryRoot = binding.kind === "registered" ? binding.descriptor.repository_root : ready.repositoryRoot
  const context = backend.context(settings.context, ({ sessionId, code }) =>
    log("[atomic] vault context unavailable", { sessionId, code }),
  )
  const kickoff = createIntentKickoff(
    client,
    (sessionId, code) => log("[atomic] intent kickoff skipped", { sessionId, code }),
    intentKickoffReceipts("opencode", repositoryRoot),
  )
  const operations = new Map<string, Promise<ReturnType<typeof createAtomicOperations>>>()
  let service: Promise<AtomicWorkspaceService> | undefined
  const workspaceService = () =>
    (service ??= createAtomicWorkspaceService({
      authorization: { ...ready, repositoryRoot },
      isolation: settings.isolation,
      integrateRunChild: backend.integrateRunChild,
      home,
      sandboxRoot: settings.isolation.sandbox_root,
      timeoutMs: settings.isolation.timeout_ms,
      flushParent: async (sessionId) => {
        const receipt = await backend.recording?.flush(
          { sessionId, generation: 1 },
          { timeoutMs: settings.recording.timeout_ms },
        )
        return receipt !== undefined && receipt.started && !receipt.blocked && !receipt.pending && !receipt.failure
      },
      settleParent: (scope) => settleOpenCodeParent(backend.recording, scope),
      recorderHealthy: async ({ cwd, sessionId, workspaceId }) => {
        if (!settings.recording.enabled || !recordingHookEnabled) return false
        if (!(await backend.health(workspaceId === undefined ? sessionId : undefined)).healthy) return false
        return !(await inspectAtomicRecordingJournal(atomicRecordingJournalPath("opencode"), repositoryRoot)).some(
          (entry) =>
            workspaceId === undefined
              ? entry.session.sessionId === sessionId && entry.state === "in_flight" && !entry.dispatchingHere
              : entry.session.checkout === cwd,
        )
      },
      invalidateContext: context.invalidate,
      warn: (message) => log("[atomic] OpenCode workspace", { message }),
    }))

  async function scope(directory: string, signal?: AbortSignal) {
    const resolved = await resolveAtomicWorkspaceForCwd({
      home,
      cwd: directory,
      sandboxRoot: settings.isolation.sandbox_root,
      client,
    })
    if (resolved.kind === "registered" && resolved.descriptor.repository_root === repositoryRoot) {
      return {
        cwd: directory,
        repository: repositoryRoot,
        view: resolved.status.view,
        state: resolved.status.state,
        clean: resolved.status.clean,
        needsReindex: resolved.status.needs_reindex,
        workspace: resolved.descriptor,
      }
    }
    if (resolved.kind === "registered" || resolved.sandbox) {
      throw new AtomicError("ownership_mismatch", { operation: "workspace binding", sideEffectsPossible: false })
    }
    const status = await backend.scope(directory, signal)
    if (status.repository !== repositoryRoot) {
      throw new AtomicError("ownership_mismatch", { operation: "repository binding", sideEffectsPossible: false })
    }
    return status
  }

  function sessionOperations(sessionId: string) {
    let entry = operations.get(sessionId)
    if (entry === undefined) {
      entry = readIntentAssignment(repositoryRoot, sessionId).then((assignedIntentId) =>
        createAtomicOperations({
          client,
          context,
          sessionId,
          assignedIntentId,
          opLedger: openAtomicOpLedger(opLedgerDirectory(), { repository: repositoryRoot, sessionId }),
        }),
      )
      operations.set(sessionId, entry)
    }
    return entry
  }

  const mutationRefusal = atomicMutationRefusal(ready, process.platform)

  const isolation = readTeamIsolation(settings)
  const gitDisplacement = await createGitDisplacementGate(client)({
    settings,
    repository: repositoryRoot,
    view: ready.currentView,
    hasGit: existsSync(join(repositoryRoot, ".git")),
    mutationRefusal,
    signal: AbortSignal.timeout(5000),
  })
  if (!gitDisplacement.active && settings.displacement.git_master) {
    log("[atomic] Git displacement inactive", { reason: gitDisplacement.reason })
  }
  const workspaceActive =
    (isolation.enabled || settings.isolation?.tasks !== false) &&
    settings.isolation?.enabled !== false &&
    settings.recording.enabled &&
    recordingHookEnabled &&
    mutationRefusal === undefined
  const disposeWorkspaceService = async () => {
    if (service === undefined) return
    const current = await service.catch(() => undefined)
    current?.dispose()
  }
  if (workspaceActive && binding.kind !== "registered") {
    void workspaceService()
      .then((ws) => ws.sweep())
      .catch((error: unknown) =>
        log("[atomic] OpenCode startup workspace sweep failed", {
          code: error instanceof AtomicError ? error.code : "unexpected_error",
          error: error instanceof Error ? error.message : String(error),
        }),
      )
  }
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
            if (!info || !(await sameDirectory(info.directory, directory))) return undefined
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
    disposeWorkspaceService,
    backend,
    leaseSeconds: isolation.leaseSeconds,
    isSandbox: binding.kind === "registered",
    checkoutRoot: binding.kind === "registered" ? binding.descriptor.sandbox_dir : repositoryRoot,
    teamIsolation: isolation.enabled,
    workspaceActive,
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
    displaceGit: gitDisplacement.active,
    saveIntent: (sessionId: string, intentId: string) => saveIntentAssignment(repositoryRoot, sessionId, intentId),
    forgetSession: (sessionId: string) => {
      context.forgetSession(sessionId)
      operations.delete(sessionId)
      kickoff.forget(sessionId)
    },
  }
}

async function canonicalizeDirectory(directory: string): Promise<string> {
  return realpath(directory).catch(() => resolve(directory))
}

export async function sameDirectory(left: string, right: string): Promise<boolean> {
  if (left === right) return true
  const [canonicalLeft, canonicalRight] = await Promise.all([canonicalizeDirectory(left), canonicalizeDirectory(right)])
  return canonicalLeft === canonicalRight
}

/** The recorder keys a parent turn by its physical cwd, so a symlinked request path must resolve first. */
export async function settleOpenCodeParent(
  port: Pick<AtomicRecordingPort, "settleParent"> | undefined,
  scope: { readonly cwd: string; readonly sessionId: string; readonly untracked: readonly string[] },
): Promise<boolean> {
  if (port?.settleParent === undefined) return false
  const cwd = await realpath(scope.cwd).catch(() => scope.cwd)
  return port.settleParent({ ...scope, cwd })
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
