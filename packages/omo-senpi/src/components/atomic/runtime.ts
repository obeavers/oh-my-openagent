import { connectAtomicBackend } from "@oh-my-opencode/atomic-broker"
import { existsSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { resolveAgentHome } from "../agent-home/resolve-agent-home"
import { fileURLToPath } from "node:url"
import {
  AtomicError,
  atomicMutationRefusal,
  atomicRecordingJournalPath,
  buildAtomicWorkflowCue,
  atomicEnvironment,
  checkAtomicRecordingHealth,
  inspectAtomicRecordingJournal,
  openAtomicRecordingJournal,
  createAtomicEditedFiles,
  createAtomicEnrichScheduler,
  createAtomicOperations,
  createGitDisplacementGate,
  forkAtomicChildSession,
  createIntentKickoff,
  intentKickoffReceipts,
  OMO_ATOMIC_SKILL_PATH,
  openAtomicOpLedger,
  openAtomicWorkspaceCompletion,
  resolveAtomicWorkspaceCheckout,
  locateRegisteredAtomicWorkspace,
  spawnAtomicProcess,
  type AtomicWorkspaceOptions,
} from "@oh-my-opencode/atomic-core"
import { resolveOmoProfileName, type OmoAtomicSettings } from "@oh-my-opencode/omo-config-core"
import type { ComponentContext, ComponentLogger, SenpiExtensionAPI } from "../../extension/types"
import { loadSenpiOmoConfig } from "../config-resolution"
import { resolveContributedSkill } from "../bundled-skills/contributed-skill"
import { readSessionAncestry } from "@oh-my-opencode/senpi-task"
import { registerHostPlanCreation } from "../ulw-loop/host-create"
import { registerSenpiBatchTransactions } from "./batch-transaction"
import { registerHostCheckpoint } from "../ulw-loop/host-checkpoint"
import { registerSenpiCompletion } from "./completion"
import { registerAtomicGitBridgeTool } from "./git-bridge-tool"
import { createAtomicDistillation, registerAtomicDistillation } from "./distill"
import { registerIntentProjection } from "./intent-projection"
import { createAtomicPromptHandler } from "./prompt"
import {
  ATOMIC_QUIT_DRAIN_MS,
  atomicRecordingOwner,
  fields,
  isQuittingShutdown,
  registerPiRecording,
} from "./recording"
import { registerAtomicDoctorCommand } from "./doctor-command"
import { registerAtomicReviewCommand } from "./review-command"
import { registerAtomicRewindCommand } from "./rewind-command"
import { atomicAssignmentEntry, readAtomicSession } from "./session"
import { registerAtomicCompaction } from "./compaction"
import { registerAtomicTools } from "./tools"
import { registerAtomicWorkspaces } from "./workspaces"
import { registerSenpiWhyInjector } from "./why-injector"
import { workspaceRecordingReceipt } from "./workspace-recording-receipt"

const SKILL_NAME = "omo-atomic"
const packagedSkill = fileURLToPath(new URL("./atomic/omo-atomic/SKILL.md", import.meta.url))

export async function registerAtomicRuntime(
  pi: SenpiExtensionAPI,
  ctx: ComponentContext,
  binding: { readonly cwd: string; readonly settings: OmoAtomicSettings },
): Promise<void> {
  const { cwd, settings } = binding
  const environment = atomicEnvironment(process.env)
  if (settings.git_bridge.enabled) registerAtomicGitBridgeTool(pi, { cwd, settings, environment })
  const daemon = import.meta.resolve("#omo-atomic-broker")
  const connection = await connectAtomicBackend({
    brokerDirectory: process.env.OMO_ATOMIC_BROKER_DIR,
    profile: resolveOmoProfileName(),
    daemonEnvironment: process.env,
    localJournal: () =>
      openAtomicRecordingJournal(
        atomicRecordingJournalPath("pi"),
        join(resolveAgentHome({ env: process.env }), "atomic-recording"),
      ),
    daemon: { executable: process.execPath, args: [fileURLToPath(daemon), "daemon"] },
    cwd,
    policy: { settings, authorized: true },
    environment,
    platform: process.platform,
    spawn: spawnAtomicProcess,
  }).catch((error: unknown) => {
    ctx.logger.warn("Atomic adapter connection unavailable", {
      code: error instanceof AtomicError ? error.code : "broker_unavailable",
    })
    return undefined
  })
  if (!connection) return
  const backend = connection
  const ready = backend.probe
  if (ready.kind !== "ready") {
    await backend.close({ timeoutMs: 0 })
    if (ready.kind === "unavailable") {
      ctx.logger.warn("Atomic adapter unavailable", {
        code: ready.error.code,
        ...(ready.error.code === "not_repository"
          ? {
              hint: settings.git_bridge.enabled
                ? "Run `atomic init` or call `atomic_git_bridge` (`preview`, then `import` with `confirm: true`) to initialize Atomic in this repository."
                : "Run `atomic init` in this repository to enable Atomic tools and recording.",
            }
          : {}),
      })
    }
    return
  }
  const { client, repositoryRoot } = ready
  const checkoutBinding = await locateRegisteredAtomicWorkspace({
    home: homedir(),
    cwd,
    sandboxRoot: settings.isolation.sandbox_root,
  })
  if (checkoutBinding.kind === "not_registered" && checkoutBinding.sandbox) {
    await backend.close({ timeoutMs: 0 })
    return
  }
  const childCheckout = checkoutBinding.kind === "registered" ? checkoutBinding.descriptor.sandbox_dir : undefined
  registerSenpiWhyInjector(pi, {
    client,
    cwd,
    repository: repositoryRoot,
    timeoutMs: settings.why_timeout_ms,
    vaultBudget: settings.context.enabled ? Math.min(1500, settings.context.budget_chars) : 0,
    warn: (code) => ctx.logger.warn("Atomic Why reference skipped", { code }),
  })
  const context = backend.context(settings.context, ({ code }) =>
    ctx.logger.warn("Atomic vault context unavailable", { code }),
  )
  const sessions = new Map<string, ReturnType<typeof createAtomicOperations>>()
  const activeSessions = new Set<string>()
  const lifetimes = new Map<string, AbortController>()
  const sessionLifetime = (sessionId: string): AbortController => {
    let controller = lifetimes.get(sessionId)
    if (controller === undefined) {
      controller = new AbortController()
      lifetimes.set(sessionId, controller)
    }
    return controller
  }
  const edited = new Map<string, ReturnType<typeof createAtomicEditedFiles>>()
  const pendingEdits = new Map<string, { readonly tool: string; readonly input: unknown }>()

  pi.on("session_start", (_event, eventCtx) => {
    const surface = readAtomicSession(eventCtx)
    if (surface?.cwd === cwd) activeSessions.add(surface.id)
  })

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

  const opLedgers = join(resolveAgentHome({ env: process.env }), "atomic-ops")
  // A process or host-session child inside a managed sandbox owns that sandbox's working-copy journal.
  const ownsSandbox = async (surface: NonNullable<ReturnType<typeof readAtomicSession>>): Promise<boolean> => {
    const workspace = await resolveAtomicWorkspaceCheckout({
      home: homedir(),
      client,
      checkout: childCheckout ?? repositoryRoot,
      sandboxRoot: settings.isolation.sandbox_root,
    }).catch(() => undefined)
    const child = workspace?.owner.child
    if (child === undefined) return false
    if (child.kind === "process") return child.pid === process.pid
    if (child.kind === "host-session") {
      return (
        (surface.sessionFile !== undefined && child.session_path === surface.sessionFile) ||
        child.session_path === surface.id
      )
    }
    return false
  }

  function sessionOperations(eventCtx: unknown) {
    const surface = readAtomicSession(eventCtx)
    if (surface === undefined || surface.cwd !== cwd) return undefined
    let operations = sessions.get(surface.id)
    if (operations === undefined) {
      operations = createAtomicOperations({
        client,
        context,
        sessionId: surface.id,
        assignedIntentId: surface.assignedIntent(),
        opLedger: openAtomicOpLedger(opLedgers, { repository: repositoryRoot, sessionId: surface.id }),
      })
      sessions.set(surface.id, operations)
    }
    return operations
  }

  async function resolve(eventCtx: unknown, signal?: AbortSignal) {
    const surface = readAtomicSession(eventCtx)
    const operations = surface === undefined || surface.cwd !== cwd ? undefined : sessionOperations(eventCtx)
    if (surface === undefined || operations === undefined) {
      throw new AtomicError("ownership_mismatch", { operation: "session binding", sideEffectsPossible: false })
    }
    const status = await backend.scope(cwd, signal)
    if (status.repository !== repositoryRoot && status.repository !== childCheckout) {
      throw new AtomicError("ownership_mismatch", { operation: "repository binding", sideEffectsPossible: false })
    }
    return {
      operations,
      ownedSandbox: await ownsSandbox(surface),
      scope: {
        cwd,
        repository: repositoryRoot,
        view: status.view,
        state: status.state,
        clean: status.clean,
        needsReindex: status.needsReindex,
      },
    }
  }

  registerAtomicCompaction(pi, {
    client,
    policy: settings.context,
    resolve,
    lifetime: (sessionId) => sessionLifetime(sessionId).signal,
    logger: ctx.logger,
  })

  if (ready.capabilities.mutations && ready.identity === "present") {
    const home = homedir()
    let completionStore: ReturnType<typeof openAtomicWorkspaceCompletion> | undefined
    const childWorkspace = await resolveAtomicWorkspaceCheckout({
      home,
      client,
      checkout: childCheckout ?? repositoryRoot,
      sandboxRoot: settings.isolation.sandbox_root,
    })
    const completion = () =>
      (completionStore ??= openAtomicWorkspaceCompletion({
        home,
        repository: childWorkspace?.repository_root ?? repositoryRoot,
      }))
    registerHostCheckpoint(pi, cwd, completion)
    if (!childWorkspace) registerSenpiCompletion(pi, { cwd, completion, client, repository: repositoryRoot })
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
            (
              await resolveAtomicWorkspaceCheckout({
                home: homedir(),
                client,
                checkout: childCheckout ?? repositoryRoot,
                sandboxRoot: settings.isolation.sandbox_root,
              })
            )?.work_item ?? (await receipts.read(ancestry.rootSessionId))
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
  const mutationRefusal = atomicMutationRefusal(ready, process.platform)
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
  if (distillation !== undefined) registerAtomicDistillation(pi, ctx, distillation, cwd)
  registerIntentProjection(pi, ctx, { client, cwd })
  if (settings.memory_scope === "project_only") {
    ctx.atomicProjectRecall = settings.context.enabled && settings.displacement.memory_recall
  }
  if (mutationRefusal === undefined) {
    const gitDisplacement = await createGitDisplacementGate(client)({
      settings,
      repository: repositoryRoot,
      view: ready.currentView,
      hasGit: existsSync(join(repositoryRoot, ".git")),
      signal: AbortSignal.timeout(5000),
    })
    if (!gitDisplacement.active && settings.displacement.git_master) {
      ctx.logger.warn("Atomic Git displacement inactive", { reason: gitDisplacement.reason })
    }
    const displacement =
      settings.memory_scope === "all"
        ? settings.displacement
        : { ...settings.displacement, memory_recall: false, memory_tool: false }
    ctx.atomicDisplacement = { ...displacement, git_master: gitDisplacement.active }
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
  let flushForRewind: ((sessionId: string) => Promise<boolean>) | undefined
  let disposeWorkspaceService: (() => void) | undefined
  registerAtomicDoctorCommand(pi, {
    client,
    repositoryRoot,
    currentView: ready.currentView,
    identity: ready.identity,
    settings,
    environment,
    brokerHealth: async () => {
      const health = await backend.health()
      return { healthy: health.healthy }
    },
  })
  registerAtomicReviewCommand(pi, {
    client,
    cwd,
    currentView: ready.currentView,
    blockOn: settings.isolation.audit.block_on,
    defaultRiskProfile: settings.isolation.audit.risk_profile,
  })
  if (mutationRefusal === undefined) {
    registerSenpiBatchTransactions(pi, { cwd, logger: ctx.logger, operations: sessionOperations })
    registerAtomicRewindCommand(pi, async (commandCtx) => {
      const session = await resolve(commandCtx)
      const surface = readAtomicSession(commandCtx)
      if (surface !== undefined) {
        try {
          await flushForRewind?.(surface.id)
        } catch (error) {
          ctx.logger.warn("Atomic recording flush before rewind failed", {
            code: error instanceof AtomicError ? error.code : "unexpected_error",
          })
        }
      }
      return session.operations.execute({ ...session, tool: "atomic_op", input: { operation: "undo" } })
    })
  }
  const path = existsSync(packagedSkill) ? packagedSkill : OMO_ATOMIC_SKILL_PATH
  pi.on("resources_discover", () => {
    const skill = resolveContributedSkill({ cwd, pi, name: SKILL_NAME, env: process.env, path: () => path })
    return skill.kind === "contributed" ? { skillPaths: [skill.path] } : undefined
  })

  let workspaceOperation: Awaited<ReturnType<typeof registerAtomicWorkspaces>>["workspaceOperation"]
  if (backend.recording && ready.identity === "present") {
    const owners = new Map<string, ReturnType<typeof atomicRecordingOwner>>()
    let lastOwner: ReturnType<typeof atomicRecordingOwner> | undefined
    const resolveOwner = (surface: NonNullable<ReturnType<typeof readAtomicSession>>) => {
      const resolved = atomicRecordingOwner(settings.recording.owner, ready.hookInstalledAgents, surface.extensions)
      owners.set(surface.id, resolved)
      lastOwner = resolved
      return resolved
    }
    pi.on("session_shutdown", (_event, eventCtx) => {
      const surface = readAtomicSession(eventCtx)
      if (surface !== undefined) owners.delete(surface.id)
    })
    const home = homedir()
    const childWorkspace = await resolveAtomicWorkspaceCheckout({
      home,
      client,
      checkout: childCheckout ?? repositoryRoot,
      sandboxRoot: settings.isolation.sandbox_root,
    })
    const canonical = childWorkspace?.repository_root
    const repository = canonical ?? repositoryRoot
    const serviceOptions: AtomicWorkspaceOptions = {
      integrateRunChild: backend.integrateRunChild,
      authorization: canonical === undefined ? ready : { ...ready, repositoryRoot: canonical },
      isolation: settings.isolation,
      home,
      sandboxRoot: settings.isolation.sandbox_root,
      timeoutMs: settings.isolation.timeout_ms,
      flushParent: async (sessionId) => recorder?.flushParent(sessionId) ?? false,
      settleParent: async (scope) => backend.recording?.settleParent?.(scope) ?? false,
      recorderHealthy: async ({ sessionId, cwd, workspaceId }) => {
        const resolvedOwner = owners.get(sessionId) ?? lastOwner
        if (resolvedOwner !== "omo" && resolvedOwner !== "external") return false
        if (
          resolvedOwner === "external" &&
          !(await checkAtomicRecordingHealth(client, { cwd, sessionId, agent: "pi", view: workspaceId }))
        )
          return false
        return (
          (await backend.health(workspaceId === undefined ? sessionId : undefined)).healthy &&
          !(await inspectAtomicRecordingJournal(atomicRecordingJournalPath("pi"), repository)).some((entry) =>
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
            port: backend.recording,
            inspectRunChild: backend.inspectRunChild,
            kickoffIntent: ctx.kickoffIntent,
            settings: settings.isolation,
            service: serviceOptions,
            timeoutMs: settings.recording.timeout_ms,
            resolveOwner: (surface) =>
              atomicRecordingOwner(settings.recording.owner, ready.hookInstalledAgents, surface.extensions),
          })
        : undefined
    if (workspace !== undefined) {
      ctx.atomicWorkspace = workspace
      workspaceOperation = workspace.workspaceOperation
      disposeWorkspaceService = () => workspace.service.dispose()
    }
    // Only fork shared-checkout RPC children; isolated workspace children link via lifecycle owner_session_id
    // so parent turns and change hashes do not pollute isolated lifecycle receipts.
    const inheritedParentSessionId =
      childWorkspace === undefined ? process.env.OMO_ATOMIC_PARENT_SESSION_ID?.trim() || undefined : undefined
    const recorder = registerPiRecording(pi, {
      port: backend.recording,
      ...(inheritedParentSessionId === undefined
        ? {}
        : {
            beforeSessionStart: async (surface) => {
              if (surface.id === inheritedParentSessionId) return
              const forked = await forkAtomicChildSession({
                client,
                cwd: repository,
                parentSessionId: inheritedParentSessionId,
                childSessionId: surface.id,
                signal: AbortSignal.timeout(settings.recording.timeout_ms),
                warn: (reason, error) =>
                  ctx.logger.warn("Atomic child session fork skipped", {
                    parentSessionId: inheritedParentSessionId,
                    sessionId: surface.id,
                    reason,
                    code: error instanceof AtomicError ? error.code : "unexpected_error",
                  }),
              })
              if (forked !== undefined) return { alreadyStarted: true }
            },
          }),
      ...(enrich === undefined && workspace === undefined
        ? {}
        : {
            beforeClose: async () => {
              workspace?.service.dispose()
              await enrich?.flush()
            },
          }),
      close: backend.close,
      checkout: childCheckout ?? repositoryRoot,
      repository,
      timeoutMs: settings.recording.timeout_ms,
      logger: ctx.logger,
      resolveOwner,
      lifecycleRunId: childWorkspace?.lifecycle_run_id,
      ...(canonical === undefined ? {} : { awaitShutdown: true }),
      ...(childWorkspace === undefined ? {} : { receipt: workspaceRecordingReceipt(client, childWorkspace) }),
      ...(enrich === undefined ? {} : { onStopRecorded: (sessionId: string) => enrich.recorded(sessionId) }),
    })
    flushForRewind = recorder.flushParent
    ctx.finishAtomicShutdown = recorder.finish
  } else {
    pi.on("session_shutdown", async (event, eventCtx) => {
      const quitting = isQuittingShutdown(event)
      const surface = readAtomicSession(eventCtx)
      if (surface !== undefined) activeSessions.delete(surface.id)
      if (!quitting) return
      try {
        await enrich?.flush()
      } finally {
        await backend.close({ timeoutMs: ATOMIC_QUIT_DRAIN_MS })
      }
    })
  }
  registerAtomicTools(pi, {
    resolve,
    mutationRefusal,
    saveAssignment: (intentId) => pi.appendEntry?.(atomicAssignmentEntry, intentId),
    workspaceOperation,
    ...(distillation === undefined
      ? {}
      : {
          onIntentSubmitted: (intentId, eventCtx) => {
            const surface = readAtomicSession(eventCtx)
            return surface === undefined ? undefined : distillation.onIntentSubmitted(intentId, surface.id)
          },
        }),
  })

  const workflowCue = buildAtomicWorkflowCue({
    harness: "senpi",
    view: ready.currentView,
    readOnlyTools: ["atomic_vcs", "atomic_query", "atomic_context", "atomic_sync"],
    mutatingTools:
      mutationRefusal === undefined
        ? [
            "atomic_intent",
            "atomic_memory",
            "atomic_op",
            ...(distillation !== undefined ? ["atomic_distill"] : []),
            ...(workspaceOperation !== undefined ? ["atomic_workspace"] : []),
            ...(settings.git_bridge.enabled ? ["atomic_git_bridge"] : []),
          ]
        : [],
    workspaceActive: workspaceOperation !== undefined,
    gitDisplaced: ctx.atomicDisplacement?.git_master === true,
  })
  const warned = new Set<string>()
  pi.on(
    "before_agent_start",
    createAtomicPromptHandler({
      workflowCue,
      session(eventCtx) {
        const surface = readAtomicSession(eventCtx)
        return surface?.cwd === cwd ? surface : undefined
      },
      async lookup(query, surface, eventCtx) {
        if (!settings.context.enabled) return undefined
        try {
          const signal = AbortSignal.any([
            sessionLifetime(surface.id).signal,
            AbortSignal.timeout(settings.context.timeout_ms),
          ])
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
  pi.on("session_shutdown", (event, eventCtx) => {
    const quitting = isQuittingShutdown(event)
    const surface = readAtomicSession(eventCtx)
    if (surface !== undefined) {
      activeSessions.delete(surface.id)
      lifetimes.get(surface.id)?.abort()
      lifetimes.delete(surface.id)
      context.forgetSession(surface.id)
      sessions.delete(surface.id)
      edited.delete(surface.id)
    }
    if (quitting || surface === undefined) {
      disposeWorkspaceService?.()
      for (const controller of lifetimes.values()) controller.abort()
      lifetimes.clear()
      activeSessions.clear()
    }
  })
}

const standaloneLogger: ComponentLogger = {
  info(message, details) {
    if (!process.env.OMO_DEBUG) return
    if (details === undefined) console.error(message)
    else console.error(message, details)
  },
  warn(message, details) {
    if (details === undefined) console.warn(message)
    else console.warn(message, details)
  },
  error(message, details) {
    if (details === undefined) console.error(message)
    else console.error(message, details)
  },
}

/** Extension entry for detached DAG/workpool RPC children that omit omo.js. */
export default async function registerStandaloneAtomicExtension(pi: SenpiExtensionAPI): Promise<void> {
  const cwd = typeof pi.cwd === "string" && pi.cwd.length > 0 ? pi.cwd : process.cwd()
  const settings = loadSenpiOmoConfig({ cwd }).config.atomic
  if (settings?.enabled !== true) return
  const ctx: ComponentContext = {
    logger: standaloneLogger,
    config: { getFlag: (name) => pi.getFlag(name) },
  }
  await registerAtomicRuntime(pi, ctx, { cwd, settings })
  if (ctx.finishAtomicShutdown !== undefined) {
    const finish = ctx.finishAtomicShutdown
    pi.on("session_shutdown", () => finish())
  }
}
