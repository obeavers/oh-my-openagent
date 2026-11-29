import { connectAtomicBackend } from "@oh-my-opencode/atomic-broker"
import { existsSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { resolveAgentHome } from "../agent-home/resolve-agent-home"
import { fileURLToPath } from "node:url"
import {
  AtomicError,
  atomicRecordingJournalPath,
  atomicEnvironment,
  checkAtomicRecordingHealth,
  inspectAtomicRecordingJournal,
  openAtomicRecordingJournal,
  createAtomicEditedFiles,
  createAtomicOperations,
  createIntentKickoff,
  intentKickoffReceipts,
  OMO_ATOMIC_SKILL_PATH,
  resolveAtomicWorkspaceCheckout,
  locateRegisteredAtomicWorkspace,
  spawnAtomicProcess,
  type AtomicContextReference,
  type AtomicWorkspaceOptions,
} from "@oh-my-opencode/atomic-core"
import type { OmoAtomicSettings } from "@oh-my-opencode/omo-config-core"
import type { ComponentContext, SenpiExtensionAPI } from "../../extension/types"
import { resolveContributedSkill } from "../bundled-skills/contributed-skill"
import { readSessionAncestry } from "@oh-my-opencode/senpi-task"
import { registerHostPlanCreation } from "../ulw-loop/host-create"
import { composeAtomicPrompt } from "./prompt"
import { atomicRecordingOwner, fields, registerPiRecording } from "./recording"
import { atomicAssignmentEntry, readAtomicSession } from "./session"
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
  const daemon = import.meta.url.endsWith(".ts")
    ? import.meta.resolve("@oh-my-opencode/atomic-broker/cli")
    : new URL("./omo-atomic-broker.js", import.meta.url)
  const connection = await connectAtomicBackend({
    brokerDirectory: process.env.OMO_ATOMIC_BROKER_DIR,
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
    if (ready.kind === "unavailable") ctx.logger.warn("Atomic adapter unavailable", { code: ready.error.code })
    return
  }
  const { client, repositoryRoot } = ready
  const checkoutBinding = await locateRegisteredAtomicWorkspace({ home: homedir(), cwd })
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
  const service = backend.context(settings.context, ({ code }) =>
    ctx.logger.warn("Atomic vault context unavailable", { code }),
  )
  const sessions = new Map<string, ReturnType<typeof createAtomicOperations>>()
  const preview = new Map<string, { readonly expiresAt: number; readonly value: AtomicContextReference }>()
  const context = {
    ...service,
    invalidate(repository: string) {
      preview.clear()
      service.invalidate(repository)
    },
  }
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
    const status = await backend.scope(cwd, signal)
    if (status.repository !== repositoryRoot && status.repository !== childCheckout) {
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
      scope: { cwd, repository: repositoryRoot, view: status.view, needsReindex: status.needsReindex },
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
  registerAtomicTools(pi, {
    resolve,
    mutationRefusal: !ready.capabilities.mutations
      ? process.platform === "win32"
        ? "unsupported_platform"
        : "version_unsupported"
      : ready.identity === "missing"
        ? "identity_missing"
        : undefined,
    saveAssignment: (intentId) => pi.appendEntry?.(atomicAssignmentEntry, intentId),
  })
  if (ready.capabilities.mutations && ready.identity === "present") ctx.atomicDisplacement = settings.displacement
  const path = existsSync(packagedSkill) ? packagedSkill : OMO_ATOMIC_SKILL_PATH
  pi.on("resources_discover", () => {
    const skill = resolveContributedSkill({ cwd, pi, name: SKILL_NAME, env: process.env, path: () => path })
    return skill.kind === "contributed" ? { skillPaths: [skill.path] } : undefined
  })

  if (backend.recording && ready.identity === "present") {
    let owner: ReturnType<typeof atomicRecordingOwner> | undefined
    const resolveOwner = (surface: NonNullable<ReturnType<typeof readAtomicSession>>) => {
      owner = atomicRecordingOwner(settings.recording.owner, ready.hookInstalledAgents, surface.extensions)
      return owner
    }
    const home = homedir()
    const childWorkspace = await resolveAtomicWorkspaceCheckout({
      home,
      client,
      checkout: childCheckout ?? repositoryRoot,
    })
    const canonical = childWorkspace?.repository_root
    const repository = canonical ?? repositoryRoot
    const serviceOptions: AtomicWorkspaceOptions = {
      authorization: canonical === undefined ? ready : { ...ready, repositoryRoot: canonical },
      home,
      recorderHealthy: async ({ sessionId, cwd, workspaceId }) => {
        if (owner !== "omo" && owner !== "external") return false
        if (
          owner === "external" &&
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
            settings: settings.isolation,
            service: serviceOptions,
            timeoutMs: settings.recording.timeout_ms,
            resolveOwner: (surface) =>
              atomicRecordingOwner(settings.recording.owner, ready.hookInstalledAgents, surface.extensions),
          })
        : undefined
    if (workspace !== undefined) ctx.atomicWorkspace = workspace
    const recorder = registerPiRecording(pi, {
      port: backend.recording,
      close: backend.close,
      checkout: childCheckout ?? repositoryRoot,
      repository,
      timeoutMs: settings.recording.timeout_ms,
      logger: ctx.logger,
      resolveOwner,
      lifecycleRunId: childWorkspace?.lifecycle_run_id,
      ...(canonical === undefined ? {} : { awaitShutdown: true }),
      ...(childWorkspace === undefined ? {} : { receipt: workspaceRecordingReceipt(client, childWorkspace) }),
    })
    ctx.finishAtomicShutdown = recorder.finish
  } else {
    pi.on("session_shutdown", () => backend.close({ timeoutMs: 250 }))
  }

  const warned = new Set<string>()
  pi.on(
    "before_agent_start",
    async (event, eventCtx) => {
      if (
        typeof event !== "object" ||
        event === null ||
        !("systemPrompt" in event) ||
        typeof event.systemPrompt !== "string"
      ) {
        return undefined
      }
      const surface = readAtomicSession(eventCtx)
      if (surface === undefined || surface.cwd !== cwd || !settings.context.enabled) return undefined
      const previous = event.systemPrompt
      const render = (reference: AtomicContextReference | undefined) => {
        const systemPrompt = composeAtomicPrompt(previous, reference)
        return systemPrompt === previous ? undefined : { systemPrompt }
      }
      if ("preview" in event && event.preview === true) {
        const cached = preview.get(surface.id)
        return render(cached !== undefined && cached.expiresAt > Date.now() ? cached.value : undefined)
      }
      if (
        !("trigger" in event) ||
        event.trigger !== "prompt" ||
        !("prompt" in event) ||
        typeof event.prompt !== "string"
      ) {
        return render(undefined)
      }
      try {
        const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(settings.context.timeout_ms)])
        const { operations, scope } = await resolve(eventCtx, signal)
        const reference = await context.inject({
          scope,
          signal,
          sessionId: surface.id,
          query: event.prompt.slice(0, 4096),
          intentId: operations.assignedIntent(),
          files: edited.get(surface.id)?.list() ?? [],
        })
        if (reference === undefined) {
          preview.delete(surface.id)
          return render(undefined)
        }
        preview.set(surface.id, { value: reference, expiresAt: Date.now() + settings.context.cache_ttl_ms })
        return render(reference)
      } catch (error) {
        if (!(error instanceof AtomicError)) throw error
        if (!warned.has(error.code)) {
          warned.add(error.code)
          ctx.logger.warn("Atomic prompt context skipped", { code: error.code })
        }
        return render(undefined)
      }
    },
    { previewSafe: true, runs: "brain" },
  )
  pi.on("session_shutdown", (_event, eventCtx) => {
    lifetime.abort()
    const surface = readAtomicSession(eventCtx)
    if (surface === undefined) return
    context.forgetSession(surface.id)
    sessions.delete(surface.id)
    preview.delete(surface.id)
    edited.delete(surface.id)
  })
}
