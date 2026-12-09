import { readFile, realpath, rm, stat } from "node:fs/promises"
import { join, relative, resolve, sep } from "node:path"
import { Type } from "@sinclair/typebox"
import { Value } from "@sinclair/typebox/value"
import {
  AtomicError,
  configuredSandboxHandoff,
  createAtomicRecordingGuard,
  createAtomicWorkspaceService,
  forkAtomicChildSession,
  workspaceCommands,
  type AtomicWorkspaceDescriptor,
} from "@oh-my-opencode/atomic-core"
import {
  atomicAllocationOwner,
  ownsAtomicTaskWorkspace,
  type AtomicTaskWorkspacePort,
} from "@oh-my-opencode/senpi-task"
import type { ComponentContext, SenpiExtensionAPI } from "../../extension/types"
import { readAtomicSession } from "./session"
import { registerPiRecording } from "./recording"
import { workspaceRecordingReceipt } from "./workspace-recording-receipt"
import type { AtomicRecordingPort, AtomicRecordingSession } from "@oh-my-opencode/atomic-core"

type WorkspaceOptions = Parameters<typeof createAtomicWorkspaceService>[0]
const WORKSPACE_ID_PATTERN = /^atomic-[0-9a-f]{32}$/
const RUN_ID_PATTERN = /^[a-zA-Z0-9_-]{1,128}$/
const workspaceIdSchema = Type.String({ pattern: WORKSPACE_ID_PATTERN.source })
const runIdSchema = Type.String({ pattern: RUN_ID_PATTERN.source })

export const atomicWorkspaceParameters = Type.Object(
  {
    operation: Type.Union([
      Type.Literal("list"),
      Type.Literal("inspect"),
      Type.Literal("promote"),
      Type.Literal("cleanup"),
      Type.Literal("finish_run"),
      Type.Literal("remediate"),
    ]),
    workspace_id: Type.Optional(workspaceIdSchema),
    run_id: Type.Optional(runIdSchema),
    workspace_ids: Type.Optional(Type.Array(workspaceIdSchema)),
    remediates: Type.Optional(workspaceIdSchema),
  },
  { additionalProperties: false },
)

const MAX_ERROR_TEXT_CHARS = 500
const MISSING_STARTED_INTENT_MESSAGE =
  "No started Atomic intent found. Run atomic_intent author and atomic_intent start before launching an isolated subagent, or pass isolated: false explicitly."

function boundErrorText(value: string | undefined, maxChars = MAX_ERROR_TEXT_CHARS): string | undefined {
  if (value === undefined) return undefined
  const trimmed = value.trim()
  if (trimmed.length === 0) return undefined
  return trimmed.length <= maxChars ? trimmed : `${trimmed.slice(0, maxChars - 14)}...[truncated]`
}

function readQueuedPhase(queued: unknown): string | undefined {
  if (typeof queued !== "object" || queued === null || !("item" in queued)) return undefined
  const item = (queued as { item?: unknown }).item
  if (typeof item !== "object" || item === null || !("phase" in item)) return undefined
  const phase = (item as { phase?: unknown }).phase
  return typeof phase === "string" ? phase : undefined
}

export async function registerAtomicWorkspaces(
  pi: SenpiExtensionAPI,
  ctx: ComponentContext,
  options: {
    readonly service: WorkspaceOptions
    readonly settings: AtomicTaskWorkspacePort["settings"]
    readonly cwd: string
    readonly inspectRunChild?: (id: string) => Promise<unknown>
    readonly kickoffIntent?: (sessionId: string, title: string) => Promise<string | undefined>
    readonly port: AtomicRecordingPort
    readonly timeoutMs: number
    readonly resolveOwner: (
      surface: NonNullable<ReturnType<typeof readAtomicSession>>,
    ) => AtomicRecordingSession["owner"]
  },
) {
  const { client, repositoryRoot } = options.service.authorization
  const service = await createAtomicWorkspaceService(options.service)
  const runGuard = () =>
    createAtomicRecordingGuard({
      client,
      home: options.service.home,
      repository: repositoryRoot,
      sandboxRoot: options.service.sandboxRoot,
    })
  const pathExists = async (target: string) => {
    try {
      await stat(target)
      return true
    } catch {
      return false
    }
  }
  const hasRunView = async (runId: string): Promise<boolean> => {
    if (!RUN_ID_PATTERN.test(runId)) return false
    const guard = await runGuard()
    const base = join(guard.store.roots.sandboxes, `omo-run-${runId}`)
    return (await pathExists(join(base, "run.json"))) && (await pathExists(join(base, "tree")))
  }
  const cleanupRunView = async (runId: string): Promise<void> => {
    if (!RUN_ID_PATTERN.test(runId)) return
    const guard = await runGuard()
    const view = `omo-run-${runId}`
    const base = join(guard.store.roots.sandboxes, view)
    const tree = join(base, "tree")
    const file = join(base, "run.json")
    const release = await guard.acquire({ timeoutMs: options.service.timeoutMs ?? 5000 })
    try {
      if (!(await pathExists(base))) return
      let run: { id?: unknown; lead?: unknown; settling?: unknown } | undefined
      try {
        run = JSON.parse(await readFile(file, "utf8")) as { id?: unknown; lead?: unknown; settling?: unknown }
      } catch {
        return
      }
      if (run?.id !== runId || typeof run.lead !== "string" || run.settling !== undefined) return
      const treeExists = await pathExists(tree)
      if (treeExists) {
        let marker: { canonical?: unknown; view?: unknown } | undefined
        try {
          marker = JSON.parse(await readFile(join(tree, ".atomic-sandbox"), "utf8")) as {
            canonical?: unknown
            view?: unknown
          }
        } catch {
          return
        }
        if (marker?.canonical !== repositoryRoot || marker.view !== view) return
      }
      const listing = await client.viewList({ cwd: repositoryRoot })
      if (listing.repository_root !== repositoryRoot || listing.current_view === view) return
      const entry = listing.views.find((candidate) => candidate.name === view)
      if (entry !== undefined) {
        if (entry.scope !== "draft" || entry.parent !== run.lead) return
        if (treeExists) {
          const status = await client.status({ cwd: tree })
          if (status.view === view) {
            await client[workspaceCommands].discardSandboxView({ cwd: tree, view: run.lead })
          }
        }
        await client[workspaceCommands].viewDelete({ cwd: repositoryRoot, view })
      }
      await rm(base, { recursive: true, force: true })
    } finally {
      release()
    }
  }
  const sessions = new Map<string, NonNullable<ReturnType<typeof readAtomicSession>>>()
  const capture = (input: unknown) => {
    const read = readAtomicSession(input)
    if (read?.cwd !== options.cwd) return
    sessions.set(read.id, read)
  }
  pi.on("session_start", (_event, input) => {
    capture(input)
  })
  pi.on("session_shutdown", (_event, input) => {
    const session = readAtomicSession(input)
    if (session !== undefined) sessions.delete(session.id)
  })
  const workspaceOperation = options.settings.enabled
    ? async (input: unknown, eventCtx: unknown) => {
        try {
          const surface = readAtomicSession(eventCtx)
          if (surface?.cwd !== options.cwd || !Value.Check(atomicWorkspaceParameters, input)) {
            throw new AtomicError("invalid_input", { operation: "workspace", sideEffectsPossible: false })
          }
          if (input.operation === "list") {
            const guard = await runGuard()
            const workspaces: AtomicWorkspaceDescriptor[] = []
            for (const id of await guard.store.ids()) {
              let item: AtomicWorkspaceDescriptor
              try {
                item = await service.load(id)
              } catch (error) {
                if (error instanceof Error && "code" in error && error.code === "ENOENT") continue
                throw error
              }
              if (!ownsAtomicTaskWorkspace(surface.id, item.session_id)) continue
              if (input.run_id !== undefined && item.run_id !== input.run_id) continue
              workspaces.push(item)
            }
            const details = { workspaces }
            return { content: [{ type: "text" as const, text: JSON.stringify(details) }], details }
          }
          if (input.operation === "finish_run") {
            const runId = input.run_id
            const workspaceIds = input.workspace_ids
            if (!runId || !Array.isArray(workspaceIds) || workspaceIds.length === 0) {
              throw new AtomicError("invalid_input", {
                operation: "finish_run",
                sideEffectsPossible: false,
                message: "finish_run requires run_id and at least one workspace_id belonging to the run.",
              })
            }
            for (const entry of workspaceIds) {
              const child = await service.load(entry)
              if (!ownsAtomicTaskWorkspace(surface.id, child.session_id) || child.run_id !== runId) {
                throw new AtomicError("ownership_mismatch", {
                  operation: "finish_run",
                  sideEffectsPossible: false,
                })
              }
            }
            const detailed =
              typeof service.finishRunDetailed === "function"
                ? await service.finishRunDetailed({
                    runId,
                    sessionId: surface.id,
                    workspaces: workspaceIds,
                    explicit: true,
                  })
                : {
                    status: await service.finishRun({
                      runId,
                      sessionId: surface.id,
                      workspaces: workspaceIds,
                      explicit: true,
                    }),
                  }
            const details = {
              run_id: runId,
              workspaces: workspaceIds,
              outcome: detailed.status,
              ...("reason" in detailed && detailed.reason !== undefined ? { reason: detailed.reason } : {}),
              ...("auditSummary" in detailed && detailed.auditSummary !== undefined
                ? { auditSummary: detailed.auditSummary }
                : {}),
              ...("triage" in detailed && detailed.triage !== undefined ? { triage: detailed.triage } : {}),
              ...("triage_code" in detailed && detailed.triage_code !== undefined
                ? { triage_code: detailed.triage_code }
                : {}),
              ...("triage_review_target" in detailed && detailed.triage_review_target !== undefined
                ? { triage_review_target: detailed.triage_review_target }
                : {}),
              ...("violations" in detailed && detailed.violations !== undefined
                ? { violations: detailed.violations }
                : {}),
            }
            return { content: [{ type: "text" as const, text: JSON.stringify(details) }], details }
          }
          if (input.operation === "remediate") {
            const targetId = input.remediates ?? input.workspace_id
            if (typeof targetId !== "string" || !WORKSPACE_ID_PATTERN.test(targetId)) {
              throw new AtomicError("invalid_input", {
                operation: "remediate",
                sideEffectsPossible: false,
                message: "remediate requires a valid workspace_id or remediates identifier.",
              })
            }
            const original = await service.load(targetId)
            if (!ownsAtomicTaskWorkspace(surface.id, original.session_id)) {
              throw new AtomicError("ownership_mismatch", { operation: "remediate", sideEffectsPossible: false })
            }
            const targetRunId = input.run_id ?? original.run_id
            if (!targetRunId || !RUN_ID_PATTERN.test(targetRunId) || original.run_id !== targetRunId) {
              throw new AtomicError("invalid_input", {
                operation: "remediate",
                sideEffectsPossible: false,
                message: "Remediation requires a workspace belonging to an Atomic run.",
              })
            }
            const queued = options.inspectRunChild ? await options.inspectRunChild(targetId) : null
            const queuedPhase = readQueuedPhase(queued)
            if (queuedPhase !== undefined && queuedPhase !== "remediation") {
              throw new AtomicError("invalid_input", {
                operation: "remediate",
                sideEffectsPossible: false,
                message: "Workspace is not awaiting remediation.",
              })
            }
            const prepared = await service.prepare({
              cwd: options.cwd,
              runId: targetRunId,
              remediates: targetId,
              sessionId: atomicAllocationOwner(surface.id),
              recorderSessionId: surface.id,
              executor: "pi",
              workItem: original.work_item,
              leaseSeconds: options.settings.lease_seconds,
              handoff: configuredSandboxHandoff(options.settings),
            })
            const details = {
              run_id: targetRunId,
              remediates: targetId,
              cwd: prepared.cwd,
              descriptor: prepared.descriptor,
            }
            return { content: [{ type: "text" as const, text: JSON.stringify(details) }], details }
          }
          if (typeof input.workspace_id !== "string" || !WORKSPACE_ID_PATTERN.test(input.workspace_id)) {
            throw new AtomicError("invalid_input", { operation: input.operation, sideEffectsPossible: false })
          }
          const item = await service.load(input.workspace_id)
          if (!ownsAtomicTaskWorkspace(surface.id, item.session_id)) {
            throw new AtomicError("ownership_mismatch", { operation: "workspace", sideEffectsPossible: false })
          }
          const details =
            input.operation === "inspect"
              ? {
                  ...item,
                  ...(item.run_id && options.inspectRunChild
                    ? { mergeQueue: await options.inspectRunChild(item.workspace_id) }
                    : {}),
                }
              : input.operation === "promote"
                ? item.run_id
                  ? await service.integrate(item.workspace_id)
                  : await service.promote(item.workspace_id)
                : await service.cleanup(item.workspace_id)
          return { content: [{ type: "text" as const, text: JSON.stringify(details) }], details }
        } catch (error) {
          if (!(error instanceof Error)) throw error
          const message = boundErrorText(error.message)
          const diagnostic = error instanceof AtomicError ? boundErrorText(error.diagnostic) : undefined
          const details = {
            code: error instanceof AtomicError ? error.code : "workspace_unavailable",
            ...(message !== undefined ? { message } : {}),
            ...(diagnostic !== undefined ? { diagnostic } : {}),
          }
          return { content: [{ type: "text" as const, text: JSON.stringify(details) }], details, isError: true }
        }
      }
    : undefined
  return {
    workspaceOperation,
    service,
    settings: options.settings,
    hasRunView,
    cleanupRunView,
    correlate: (parentSessionId) => (child) => {
      child.on("session_start", async (_event, input) => {
        const session = readAtomicSession(input)
        if (!session || session.cwd !== options.cwd || options.resolveOwner(session) !== "omo") return
        // atomic session fork binds the child to the parent's view without mutating current_view;
        // dispatching hook:session-start in the shared checkout would stack a new nested view.
        await forkAtomicChildSession({
          client,
          cwd: repositoryRoot,
          parentSessionId,
          childSessionId: session.id,
          signal: AbortSignal.timeout(options.timeoutMs),
          warn: (reason, error) =>
            ctx.logger.warn("Atomic child session fork skipped", {
              parentSessionId,
              sessionId: session.id,
              reason,
              code: error instanceof AtomicError ? error.code : "unexpected_error",
            }),
        })
      })
    },
    verifyMemberRecording: (descriptor, childSessionId, verifyRecorderStopped) =>
      workspaceRecordingReceipt(client, descriptor).verify(childSessionId, verifyRecorderStopped),
    recorder: (descriptor) => (child) => {
      // Isolated workspaces link parent lineage via atomic agent lifecycle (owner_session_id + work_item_id).
      // Calling `atomic session fork` here clones parent turns and change hashes into the child session ledger,
      // polluting `lifecycle end` receipts and failing run-view integration checks.
      registerPiRecording(child, {
        port: options.port,
        logger: ctx.logger,
        checkout: descriptor.sandbox_dir,
        repository: repositoryRoot,
        lifecycleRunId: descriptor.lifecycle_run_id,
        expectedCwd: resolve(descriptor.sandbox_dir, descriptor.relative_cwd),
        timeoutMs: options.timeoutMs,
        resolveOwner: options.resolveOwner,
        awaitShutdown: true,
      })
    },
    async resolveSource(cwd, sessionId) {
      const autoKickoff = options.settings.intent_policy === "auto_kickoff"
      let intent = sessions.get(sessionId)?.assignedIntent()
      let kickedOff = false
      if (intent === undefined && autoKickoff && options.kickoffIntent !== undefined) {
        intent = await options.kickoffIntent(sessionId, "Isolated subagent work")
        kickedOff = true
      }
      if (intent === undefined)
        throw new AtomicError("invalid_input", {
          operation: "workspace",
          sideEffectsPossible: false,
          message: MISSING_STARTED_INTENT_MESSAGE,
        })
      const ownedCwd = await realpath(resolve(options.cwd, cwd))
      const rel = relative(repositoryRoot, ownedCwd)
      if (rel === ".." || rel.startsWith(`..${sep}`)) {
        throw new AtomicError("unsafe_path", { operation: "workspace cwd", sideEffectsPossible: false })
      }
      const signal = AbortSignal.timeout(options.settings.timeout_ms)
      const repoCheck =
        typeof client.viewList === "function"
          ? await client.viewList({ cwd: ownedCwd, signal })
          : await client.status({ cwd: ownedCwd, signal })
      if (repoCheck.repository_root !== repositoryRoot) {
        throw new AtomicError("ownership_mismatch", { operation: "workspace source", sideEffectsPossible: false })
      }
      let intents = await client.intentList({
        cwd: ownedCwd,
        signal: AbortSignal.timeout(options.settings.timeout_ms),
      })
      if (!intents.some((item) => item.id === intent && item.status === "in_progress")) {
        if (autoKickoff && !kickedOff && options.kickoffIntent !== undefined) {
          const started = await options.kickoffIntent(sessionId, "Isolated subagent work")
          if (started !== undefined) {
            intent = started
            intents = await client.intentList({
              cwd: ownedCwd,
              signal: AbortSignal.timeout(options.settings.timeout_ms),
            })
          }
        }
        if (!intents.some((item) => item.id === intent && item.status === "in_progress")) {
          throw new AtomicError("invalid_input", {
            operation: "workspace",
            sideEffectsPossible: false,
            message: MISSING_STARTED_INTENT_MESSAGE,
          })
        }
      }
      return { cwd: ownedCwd, intent }
    },
  } satisfies AtomicTaskWorkspacePort & { readonly workspaceOperation: typeof workspaceOperation }
}
