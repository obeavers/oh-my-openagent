import { AtomicError } from "@oh-my-opencode/atomic-core"
import type { SenpiExtensionAPI } from "../../extension/types"

type Notify = (message: string, type?: "info" | "warning" | "error") => void

function notifier(ctx: unknown): Notify | undefined {
  if (typeof ctx !== "object" || ctx === null || !("ui" in ctx)) return undefined
  const { ui } = ctx
  if (typeof ui !== "object" || ui === null || !("notify" in ui) || typeof ui.notify !== "function") return undefined
  const notify = ui.notify.bind(ui)
  return (message, type) => {
    notify(message, type)
  }
}

function refused(outcome: unknown): boolean {
  return typeof outcome === "object" && outcome !== null && "kind" in outcome && outcome.kind === "refused"
}

export function registerAtomicRewindCommand(
  pi: Pick<SenpiExtensionAPI, "registerCommand">,
  rewind: (commandCtx: unknown) => Promise<unknown>,
): void {
  pi.registerCommand("rewind", {
    description: "Undo this session's last Atomic operation and restore its files.",
    handler: async (_args: string, ctx: unknown) => {
      const notify = notifier(ctx)
      try {
        const outcome = await rewind(ctx)
        notify?.(`Atomic rewind: ${JSON.stringify(outcome)}`, refused(outcome) ? "warning" : "info")
      } catch (error) {
        if (!(error instanceof AtomicError)) throw error
        notify?.(`Atomic rewind failed (${error.code}): ${error.message} ${error.recovery}`, "error")
      }
    },
  })
}
