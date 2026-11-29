import { realpath } from "node:fs/promises"
import { relative, resolve, sep } from "node:path"
import { Type } from "@sinclair/typebox"
import { Value } from "@sinclair/typebox/value"
import { AtomicError, createAtomicWorkspaceService } from "@oh-my-opencode/atomic-core"
import { ownsAtomicTaskWorkspace, type AtomicTaskWorkspacePort } from "@oh-my-opencode/senpi-task"
import type { ComponentContext, SenpiExtensionAPI } from "../../extension/types"
import { readAtomicSession } from "./session"
import { registerPiRecording } from "./recording"
import { workspaceRecordingReceipt } from "./workspace-recording-receipt"
import type { AtomicRecordingPort, AtomicRecordingSession } from "@oh-my-opencode/atomic-core"

type WorkspaceOptions = Parameters<typeof createAtomicWorkspaceService>[0]
export const atomicWorkspaceParameters = Type.Object(
  {
    operation: Type.Union([Type.Literal("inspect"), Type.Literal("promote"), Type.Literal("cleanup")]),
    workspace_id: Type.String({ pattern: "^atomic-[0-9a-f]{32}$" }),
  },
  { additionalProperties: false },
)

export async function registerAtomicWorkspaces(
  pi: SenpiExtensionAPI,
  ctx: ComponentContext,
  options: {
    readonly service: WorkspaceOptions
    readonly settings: AtomicTaskWorkspacePort["settings"]
    readonly cwd: string
    readonly inspectRunChild?: (id: string) => Promise<unknown>
    readonly port: AtomicRecordingPort
    readonly timeoutMs: number
    readonly resolveOwner: (
      surface: NonNullable<ReturnType<typeof readAtomicSession>>,
    ) => AtomicRecordingSession["owner"]
  },
) {
  const { client, repositoryRoot } = options.service.authorization
  const service = await createAtomicWorkspaceService(options.service)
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
                ? await service.promote(item.workspace_id)
                : await service.cleanup(item.workspace_id)
          return { content: [{ type: "text" as const, text: JSON.stringify(details) }], details }
        } catch (error) {
          if (!(error instanceof Error)) throw error
          const details = { code: error instanceof AtomicError ? error.code : "workspace_unavailable" }
          return { content: [{ type: "text" as const, text: JSON.stringify(details) }], details, isError: true }
        }
      }
    : undefined
  return {
    workspaceOperation,
    service,
    settings: options.settings,
    correlate: (parentSessionId) => (child) => {
      child.on("session_start", async (_event, input) => {
        const session = readAtomicSession(input)
        if (!session || session.cwd !== options.cwd || options.resolveOwner(session) !== "omo") return
        await client.dispatchHook({
          cwd: session.cwd,
          agent: "pi",
          verb: "session-start",
          timeoutMs: options.timeoutMs,
          payload: {
            cwd: session.cwd,
            session_id: session.id,
            parent_session_id: parentSessionId,
            model: session.model,
            provider: session.provider,
            source: "startup",
            timestamp: new Date().toISOString(),
          },
        })
      })
    },
    verifyMemberRecording: (descriptor, childSessionId, verifyRecorderStopped) =>
      workspaceRecordingReceipt(client, descriptor).verify(childSessionId, verifyRecorderStopped),
    recorder: (descriptor) => (child) => {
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
      const intent = sessions.get(sessionId)?.assignedIntent()
      if (intent === undefined)
        throw new AtomicError("invalid_input", {
          operation: "workspace",
          sideEffectsPossible: false,
          message: "Use atomic_intent new and start before launching an Atomic workspace.",
        })
      const ownedCwd = await realpath(resolve(options.cwd, cwd))
      const rel = relative(repositoryRoot, ownedCwd)
      if (rel === ".." || rel.startsWith(`..${sep}`)) {
        throw new AtomicError("unsafe_path", { operation: "workspace cwd", sideEffectsPossible: false })
      }
      const status = await client.status({ cwd: ownedCwd, signal: AbortSignal.timeout(options.settings.timeout_ms) })
      if (status.repository_root !== repositoryRoot) {
        throw new AtomicError("ownership_mismatch", { operation: "workspace source", sideEffectsPossible: false })
      }
      const intents = await client.intentList({
        cwd: ownedCwd,
        signal: AbortSignal.timeout(options.settings.timeout_ms),
      })
      if (!intents.some((item) => item.id === intent && item.status === "in_progress")) {
        throw new AtomicError("invalid_input", {
          operation: "workspace",
          sideEffectsPossible: false,
          message: "Start the assigned Atomic intent before launching an isolated child.",
        })
      }
      return { cwd: ownedCwd, intent }
    },
  } satisfies AtomicTaskWorkspacePort & { readonly workspaceOperation: typeof workspaceOperation }
}
