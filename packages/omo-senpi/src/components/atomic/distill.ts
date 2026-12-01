import { Type, type Static } from "@sinclair/typebox"
import { Value } from "@sinclair/typebox/value"
import {
  AtomicError,
  applyDistillation,
  distillationLedger,
  planDistillation,
  type AtomicClient,
  type DistillationLedger,
  type DistillationPlan,
  type DistillationReport,
} from "@oh-my-opencode/atomic-core"
import type { ComponentContext, SenpiExtensionAPI } from "../../extension/types"
import { isQuittingShutdown } from "./recording"
import { readAtomicSession } from "./session"

const TOOL_NAME = "atomic_distill"
const COMMAND_NAME = "atomic-distill"

function notifyCommand(ctx: unknown, message: string, level: "info" | "warning" | "error"): void {
  if (typeof ctx !== "object" || ctx === null || !("ui" in ctx)) return
  const { ui } = ctx
  if (typeof ui !== "object" || ui === null || !("notify" in ui) || typeof ui.notify !== "function") return
  Reflect.apply(ui.notify, ui, [message, level])
}
const input = Type.Object(
  {
    operation: Type.Union([Type.Literal("plan"), Type.Literal("apply")]),
    intent_id: Type.Optional(Type.String({ minLength: 1 })),
  },
  { additionalProperties: false },
)

export type AtomicDistillationOptions = {
  readonly client: Pick<AtomicClient, "memoryNew" | "memoryAttest" | "vaultSync" | "memoryShow">
  readonly cwd: string
  readonly repository: string
  readonly env: Readonly<Record<string, string | undefined>>
  readonly assignedIntent: (sessionId: string) => string | undefined
  readonly ledger?: DistillationLedger
}

export type AtomicDistillation = {
  plan(sessionId: string, intentId?: string): Promise<DistillationPlan>
  apply(sessionId: string, intentId?: string): Promise<DistillationReport>
  /** Post-intent distillation: every project note the intent touched gets its lifecycle status written. */
  onIntentSubmitted(intentId: string, sessionId: string): Promise<void>
}

function summarizeDistillationPlan(plan: DistillationPlan) {
  const counts = { create: 0, supersede: 0, retract: 0, keep: 0, skip_private: 0 }
  for (const action of plan.actions) counts[action.kind] += 1
  return { ...(plan.intentId === undefined ? {} : { intent_id: plan.intentId }), ...counts, actions: plan.actions }
}

export function createAtomicDistillation(
  ctx: ComponentContext,
  options: AtomicDistillationOptions,
): AtomicDistillation {
  const ledger = options.ledger ?? distillationLedger(options.repository, options.env)
  let distilled: Promise<ReadonlySet<string>> | undefined
  const refreshDistilled = () =>
    (distilled = ledger
      .read()
      .then((entries) => new Set(entries.filter((entry) => entry.status === "active").map((entry) => entry.path))))
  ctx.atomicDistilledPaths = () => distilled ?? refreshDistilled()
  async function plan(sessionId: string, intentId?: string): Promise<DistillationPlan> {
    const candidates = (await ctx.atomicProjectMemory?.(sessionId)) ?? []
    return planDistillation(candidates, await ledger.read(), {
      intentId: intentId ?? options.assignedIntent(sessionId),
    })
  }
  async function apply(sessionId: string, intentId?: string): Promise<DistillationReport> {
    try {
      return await applyDistillation(await plan(sessionId, intentId), {
        client: options.client,
        cwd: options.cwd,
        repository: options.repository,
        ledger,
      })
    } finally {
      void refreshDistilled()
    }
  }
  return {
    plan,
    apply,
    async onIntentSubmitted(intentId, sessionId) {
      try {
        const report = await apply(sessionId, intentId)
        if (report.moves.length > 0)
          ctx.logger.info("Atomic post-intent distillation", { intentId, moves: report.moves })
      } catch (error) {
        ctx.logger.warn("Atomic post-intent distillation skipped", {
          intentId,
          code: error instanceof AtomicError ? error.code : "unexpected_error",
        })
      }
    },
  }
}

export function registerAtomicDistillation(
  pi: SenpiExtensionAPI,
  ctx: ComponentContext,
  distillation: AtomicDistillation,
  cwd: string,
): void {
  const activeSessions = new Set<string>()
  pi.on("session_start", (_event, eventCtx) => {
    const session = readAtomicSession(eventCtx)
    if (session?.cwd !== cwd) return
    activeSessions.delete(session.id)
    activeSessions.add(session.id)
  })
  pi.on("session_shutdown", (event, eventCtx) => {
    const session = readAtomicSession(eventCtx)
    if (session !== undefined) activeSessions.delete(session.id)
    if (isQuittingShutdown(event)) activeSessions.clear()
  })
  const run = async (sessionId: string, args: Static<typeof input>) => {
    if (args.operation === "plan") return summarizeDistillationPlan(await distillation.plan(sessionId, args.intent_id))
    return distillation.apply(sessionId, args.intent_id)
  }
  pi.registerTool({
    name: TOOL_NAME,
    label: TOOL_NAME,
    description:
      "Plan or apply distillation of this repository's project memory notes into the Atomic vault; personal memory never moves.",
    parameters: input,
    executionMode: "sequential",
    async execute(_id: string, args: unknown, _signal: unknown, _update: unknown, eventCtx: unknown) {
      const session = readAtomicSession(eventCtx)
      if (!session || session.cwd !== cwd || !Value.Check(input, args)) {
        const details = { code: "invalid_input", operation: TOOL_NAME }
        return { content: [{ type: "text", text: JSON.stringify(details) }], details, isError: true }
      }
      try {
        const result = await run(session.id, args)
        return { content: [{ type: "text", text: JSON.stringify(result) }], details: result }
      } catch (error) {
        if (!(error instanceof AtomicError)) throw error
        const details = { code: error.code, operation: error.operation, recovery: error.recovery }
        return { content: [{ type: "text", text: JSON.stringify(details) }], details, isError: true }
      }
    },
  })
  pi.registerCommand(COMMAND_NAME, {
    description:
      "Preview (`/atomic-distill`) or apply (`/atomic-distill apply`) project memory distillation into the Atomic vault.",
    handler: async (args: string, commandCtx?: unknown) => {
      const commandSession = readAtomicSession(commandCtx)
      const activeSessionId =
        commandSession !== undefined
          ? commandSession.cwd === cwd
            ? commandSession.id
            : undefined
          : [...activeSessions].at(-1)
      if (activeSessionId === undefined) {
        const message = "No Atomic-bound session in this directory."
        notifyCommand(commandCtx, message, "warning")
        return message
      }
      const operation = args.trim() === "apply" ? "apply" : "plan"
      try {
        const formatted = JSON.stringify(await run(activeSessionId, { operation }), null, 2)
        notifyCommand(commandCtx, `Atomic distillation ${operation} completed.`, "info")
        await pi.sendMessage(
          { customType: "omo-atomic:distill", content: formatted, display: true },
          { triggerTurn: false },
        )
        return formatted
      } catch (error) {
        if (!(error instanceof AtomicError)) throw error
        ctx.logger.warn("Atomic distillation command failed", { code: error.code })
        const message = `Atomic distillation failed: ${error.code}`
        notifyCommand(commandCtx, message, "error")
        return message
      }
    },
  })
}
