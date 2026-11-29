import { existsSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import {
  AtomicError,
  atomicRecordingJournalPath,
  checkAtomicRecordingHealth,
  createAtomicContextService,
  createAtomicEditedFiles,
  createAtomicEnrichScheduler,
  createAtomicOperations,
  createIntentKickoff,
  intentKickoffReceipts,
  createAtomicWorkspaceService,
  OMO_ATOMIC_SKILL_PATH,
  openAtomicRecordingJournal,
  probeAtomic,
  resolveAtomicWorkspaceCheckout,
  spawnAtomicProcess,
  type AtomicWorkspaceOptions,
} from "@oh-my-opencode/atomic-core"
import type { OmoAtomicSettings } from "@oh-my-opencode/omo-config-core"
import type { ComponentContext, SenpiExtensionAPI } from "../../extension/types"
import { resolveContributedSkill } from "../bundled-skills/contributed-skill"
import { readSessionAncestry } from "@oh-my-opencode/senpi-task"
import { resolveAgentHome } from "../agent-home/resolve-agent-home"
import { registerHostPlanCreation } from "../ulw-loop/host-create"
import { createAtomicDistillation, registerAtomicDistillation } from "./distill"
import { registerIntentProjection } from "./intent-projection"
import { createAtomicPromptHandler } from "./prompt"
import { atomicRecordingOwner, fields, registerPiRecording } from "./recording"
import { atomicAssignmentEntry, readAtomicSession } from "./session"
import { registerAtomicTools } from "./tools"
import { registerAtomicWorkspaces } from "./workspaces"
import { registerSenpiWhyInjector } from "./why-injector"
import { workspaceRecordingReceipt } from "./workspace-recording-receipt"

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
] as const
const SKILL_NAME = "omo-atomic"
const packagedSkill = fileURLToPath(new URL("./atomic/omo-atomic/SKILL.md", import.meta.url))

export async function registerAtomicRuntime(
  pi: SenpiExtensionAPI,
  ctx: ComponentContext,
  binding: { readonly cwd: string; readonly settings: OmoAtomicSettings },
): Promise<void> {
  const { cwd, settings } = binding
  const environment: Record<string, string> = {}
  for (const key of ENV_KEYS) {
    const value = process.env[key]
    if (value !== undefined) environment[key] = value
  }
  const ready = await probeAtomic({
    cwd,
    policy: { settings, authorized: true },
    environment,
    platform: process.platform,
    spawn: spawnAtomicProcess,
  })
  if (ready.kind !== "ready") {
    if (ready.kind === "unavailable") ctx.logger.warn("Atomic adapter unavailable", { code: ready.error.code })
    return
  }
  const { client, repositoryRoot } = ready
  registerSenpiWhyInjector(pi, {
    client,
    cwd,
    repository: repositoryRoot,
    timeoutMs: settings.why_timeout_ms,
    vaultBudget: settings.context.enabled ? Math.min(1500, settings.context.budget_chars) : 0,
    warn: (code) => ctx.logger.warn("Atomic Why reference skipped", { code }),
  })
  const context = createAtomicContextService({
    client,
    policy: settings.context,
    warn: ({ code }) => ctx.logger.warn("Atomic vault context unavailable", { code }),
  })
  const sessions = new Map<string, ReturnType<typeof createAtomicOperations>>()
  const lifetime = new AbortController()
  const edited = new Map<string, ReturnType<typeof createAtomicEditedFiles>>()
  const pendingEdits = new Map<string, { readonly tool: string; readonly input: unknown }>()

  pi.on("tool_execution_start", (event) => {
    const { toolName, toolCallId, args } = fields(event)
    if (typeof toolName === "string" && typeof toolCallId === "string")
      pendingEdits.set(toolCallId, { tool: toolName, input: args })
  })
  pi.on("tool_execution_end", (event, eventCtx) => {
    const { toolCallId, isError } = fields(event)
    const started = typeof toolCallId === "string" ? pendingEdits.get(toolCallId) : undefined
    if (typeof toolCallId === "string") pendingEdits.delete(toolCallId)
    const surface = readAtomicSession(eventCtx)
    if (started === undefined || isError === true || surface === undefined || surface.cwd !== cwd) return
    const files = edited.get(surface.id) ?? createAtomicEditedFiles()
    edited.set(surface.id, files)
    files.note({ repository: repositoryRoot, cwd, ...started })
  })

  async function resolve(eventCtx: unknown, signal?: AbortSignal) {
    const surface = readAtomicSession(eventCtx)
    if (surface === undefined || surface.cwd !== cwd) {
      throw new AtomicError("ownership_mismatch", { operation: "session binding", sideEffectsPossible: false })
    }
    const status = await client.status({ cwd, signal })
    if (status.repository_root !== repositoryRoot) {
      throw new AtomicError("ownership_mismatch", { operation: "repository binding", sideEffectsPossible: false })
    }
    let operations = sessions.get(surface.id)
    if (operations === undefined) {
      const assignedIntentId = surface.assignedIntent()
      operations = createAtomicOperations({ client, context, sessionId: surface.id, assignedIntentId })
      sessions.set(surface.id, operations)
    }
    return {
      operations,
      scope: {
        cwd,
        repository: repositoryRoot,
        view: status.view,
        state: status.state,
        needsReindex: status.needs_reindex,
      },
    }
  }

  if (ready.capabilities.mutations && ready.identity === "present") {
    const receipts = intentKickoffReceipts("senpi", repositoryRoot)
    const kickoff = createIntentKickoff(
      client,
      (sessionId, code) => ctx.logger.warn("Atomic intent kickoff skipped", { sessionId, code }),
      receipts,
    )
    const hosts = new Map<string, unknown>()
    pi.on("session_start", (_event, host) => {
      const session = readAtomicSession(host)
      if (session?.cwd === cwd) hosts.set(session.id, host)
    })
    pi.on("session_shutdown", (_event, host) => {
      const session = readAtomicSession(host)
      if (session) {
        hosts.delete(session.id)
        kickoff.forget(session.id)
      }
    })
    ctx.kickoffIntent = async (id, title) => {
      const host = hosts.get(id)
      if (!host) return undefined
      const ancestry = readSessionAncestry(pi)
      if (ancestry) {
        const assigned = readAtomicSession(host)?.assignedIntent()
        if (assigned || !ancestry.rootSessionId) return assigned
        try {
          return (
            (await resolveAtomicWorkspaceCheckout({ home: homedir(), client, checkout: repositoryRoot }))?.work_item ??
            (await receipts.read(ancestry.rootSessionId))
          )
        } catch (error) {
          ctx.logger.warn("Atomic inherited intent unavailable", {
            code: error instanceof AtomicError ? error.code : "unexpected_error",
          })
          return undefined
        }
      }
      return kickoff.start(id, title, async () => ({
        ...(await resolve(host)),
        save: (intent) => pi.appendEntry?.(atomicAssignmentEntry, intent),
      }))
    }
    registerHostPlanCreation(pi, cwd, ctx.kickoffIntent)
  }
  const mutationRefusal = !ready.capabilities.mutations
    ? process.platform === "win32"
      ? "unsupported_platform"
      : "version_unsupported"
    : ready.identity === "missing"
      ? "identity_missing"
      : undefined
  const distillation =
    mutationRefusal === undefined
      ? createAtomicDistillation(ctx, {
          client,
          cwd,
          repository: repositoryRoot,
          env: process.env,
          assignedIntent: (sessionId) => sessions.get(sessionId)?.assignedIntent(),
        })
      : undefined
  registerAtomicTools(pi, {
    resolve,
    mutationRefusal,
    saveAssignment: (intentId) => pi.appendEntry?.(atomicAssignmentEntry, intentId),
    ...(distillation === undefined
      ? {}
      : {
          onIntentSubmitted: (intentId, eventCtx) => {
            const surface = readAtomicSession(eventCtx)
            return surface === undefined ? undefined : distillation.onIntentSubmitted(intentId, surface.id)
          },
        }),
  })
  if (distillation !== undefined) registerAtomicDistillation(pi, ctx, distillation, cwd)
  registerIntentProjection(pi, ctx, { client, cwd })
  if (settings.memory_scope === "project_only") {
    ctx.atomicProjectRecall = settings.context.enabled && settings.displacement.memory_recall
  }
  if (mutationRefusal === undefined) {
    ctx.atomicDisplacement =
      settings.memory_scope === "all"
        ? settings.displacement
        : { ...settings.displacement, memory_recall: false, memory_tool: false }
  }
  const enrich =
    settings.enrich.enabled && mutationRefusal === undefined
      ? createAtomicEnrichScheduler({
          client,
          cwd,
          debounceMs: settings.enrich.debounce_ms,
          warn: (code) => ctx.logger.warn("Atomic query enrich skipped", { code }),
        })
      : undefined
  const path = existsSync(packagedSkill) ? packagedSkill : OMO_ATOMIC_SKILL_PATH
  pi.on("resources_discover", () => {
    const skill = resolveContributedSkill({ cwd, pi, name: SKILL_NAME, env: process.env, path: () => path })
    return skill.kind === "contributed" ? { skillPaths: [skill.path] } : undefined
  })

  if (settings.recording.enabled && ready.capabilities.recording && ready.identity === "present") {
    let owner: ReturnType<typeof atomicRecordingOwner> | undefined
    const resolveOwner = (surface: NonNullable<ReturnType<typeof readAtomicSession>>) => {
      owner = atomicRecordingOwner(settings.recording.owner, ready.hookInstalledAgents, surface.extensions)
      return owner
    }
    const home = homedir()
    const childWorkspace = await resolveAtomicWorkspaceCheckout({ home, client, checkout: repositoryRoot })
    const canonical = childWorkspace?.repository_root
    const repository = canonical ?? repositoryRoot
    const journal = await openAtomicRecordingJournal(
      atomicRecordingJournalPath("pi"),
      join(resolveAgentHome({ env: process.env }), "atomic-recording"),
    )
    let recorder: ReturnType<typeof registerPiRecording> | undefined
    const serviceOptions: AtomicWorkspaceOptions = {
      authorization: canonical === undefined ? ready : { ...ready, repositoryRoot: canonical },
      home,
      recorderHealthy: async ({ sessionId, cwd, workspaceId }) => {
        if (owner !== "omo" && owner !== "external") return false
        const healthy =
          recorder === undefined || workspaceId !== undefined
            ? await checkAtomicRecordingHealth(client, { agent: "pi", sessionId, cwd, view: workspaceId })
            : await recorder.isHealthy(sessionId, cwd)
        return (
          healthy &&
          !journal
            .entries(repository)
            .some((entry) =>
              workspaceId === undefined
                ? entry.session.sessionId === sessionId && entry.state === "in_flight" && !entry.dispatchingHere
                : entry.session.checkout === cwd,
            )
        )
      },
      invalidateContext: context.invalidate,
      warn: (message: string) => ctx.logger.warn(message),
    }
    const workspace =
      canonical === undefined
        ? await registerAtomicWorkspaces(pi, ctx, {
            cwd,
            context,
            settings: settings.isolation,
            service: serviceOptions,
            timeoutMs: settings.recording.timeout_ms,
            journal,
            resolveOwner: (surface) =>
              atomicRecordingOwner(settings.recording.owner, ready.hookInstalledAgents, surface.extensions),
          })
        : undefined
    if (workspace !== undefined) ctx.atomicWorkspace = workspace
    const lockService = workspace?.service ?? (await createAtomicWorkspaceService(serviceOptions))
    recorder = registerPiRecording(pi, {
      client,
      context,
      checkout: repositoryRoot,
      repository,
      journal,
      timeoutMs: settings.recording.timeout_ms,
      logger: ctx.logger,
      resolveOwner,
      acquireLock: lockService.acquireRecordingLock,
      ...(canonical === undefined ? {} : { awaitShutdown: true }),
      ...(childWorkspace === undefined ? {} : { receipt: workspaceRecordingReceipt(client, childWorkspace) }),
      ...(enrich === undefined ? {} : { onStopRecorded: (sessionId: string) => enrich.recorded(sessionId) }),
    })
    ctx.finishAtomicShutdown = recorder.finish
  }

  const warned = new Set<string>()
  pi.on(
    "before_agent_start",
    createAtomicPromptHandler({
      session(eventCtx) {
        const surface = readAtomicSession(eventCtx)
        return surface?.cwd === cwd ? surface : undefined
      },
      async lookup(query, surface, eventCtx) {
        if (!settings.context.enabled) return undefined
        try {
          const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(settings.context.timeout_ms)])
          const { operations, scope } = await resolve(eventCtx, signal)
          const { role } = fields(pi.sessionContext)
          return await context.inject({
            scope,
            signal,
            sessionId: surface.id,
            query,
            role: typeof role === "string" ? role : undefined,
            intentId: operations.assignedIntent(),
            files: edited.get(surface.id)?.list() ?? [],
          })
        } catch (error) {
          if (!(error instanceof AtomicError)) throw error
          if (!warned.has(error.code)) {
            warned.add(error.code)
            ctx.logger.warn("Atomic prompt context skipped", { code: error.code })
          }
          return undefined
        }
      },
    }),
    { previewSafe: true, runs: "brain" },
  )
  pi.on("session_shutdown", (_event, eventCtx) => {
    lifetime.abort()
    const surface = readAtomicSession(eventCtx)
    if (surface === undefined) return
    context.forgetSession(surface.id)
    sessions.delete(surface.id)
    edited.delete(surface.id)
    return enrich?.flush()
  })
}
