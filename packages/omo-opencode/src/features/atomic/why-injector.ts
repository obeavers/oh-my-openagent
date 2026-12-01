import { atomicEditPaths, createAtomicWhyInjector } from "@oh-my-opencode/atomic-core"
import type { Hooks } from "@opencode-ai/plugin"
import { log } from "../../shared/logger"
import type { ActiveAtomicRuntime } from "./runtime"

const READ_TOOLS = new Set(["read", "file_read"])
const READ_PATH_KEYS = ["filePath", "file_path", "path"] as const

function readToolPath(tool: string, args: unknown): string | undefined {
  if (!READ_TOOLS.has(tool.toLowerCase())) return undefined
  if (typeof args !== "object" || args === null) return undefined
  for (const key of READ_PATH_KEYS) {
    const value = (args as Record<string, unknown>)[key]
    if (typeof value === "string" && value.length > 0) return value
  }
  return undefined
}

/**
 * Warms why-cards asynchronously on file reads, starts any uncached fetch when an edit begins,
 * and prepends the card once the edit returns so lookup overlaps tool execution. Cards are read
 * from the session's own checkout, which is the sandbox for an isolated child.
 */
export function createOpenCodeWhyInjector(
  runtime: ActiveAtomicRuntime,
  directoryFor: (sessionId: string) => Promise<string | undefined>,
) {
  const { settings, checkoutRoot } = runtime
  const injector = createAtomicWhyInjector({
    client: runtime.ready.client,
    timeoutMs: settings.why_timeout_ms,
    vaultBudget: settings.context.enabled ? Math.min(1500, settings.context.budget_chars) : 0,
    warn: (code) => log("[atomic] Why reference skipped", { code }),
  })
  const pending = new Map<
    string,
    Map<string, Promise<{ readonly card: string | undefined; readonly paths: readonly string[] }>>
  >()
  function forget(sessionID: string) {
    injector.forget(sessionID)
    pending.delete(sessionID)
  }
  const before: NonNullable<Hooks["tool.execute.before"]> = async (input, output) => {
    const { sessionID, callID, tool } = input
    const readPath = readToolPath(tool, output.args)
    if (readPath !== undefined) {
      void directoryFor(sessionID)
        .then((cwd) => {
          if (cwd !== undefined) {
            injector.warm({ sessionId: sessionID, repository: checkoutRoot, cwd, path: readPath })
          }
        })
        .catch(() => undefined)
      return
    }
    const calls = pending.get(sessionID) ?? new Map()
    pending.set(sessionID, calls)
    const entry = directoryFor(sessionID)
      .then(async (cwd) => {
        if (cwd === undefined) return { card: undefined, paths: [] as readonly string[] }
        const paths = atomicEditPaths({ repository: checkoutRoot, cwd, tool, input: output.args })
        const card = await injector.before({
          sessionId: sessionID,
          repository: checkoutRoot,
          cwd,
          tool,
          input: output.args,
        })
        return { card, paths }
      })
      .catch((error: unknown) => {
        log("[atomic] Why reference skipped", { code: error instanceof Error ? error.name : "unexpected_error" })
        return { card: undefined, paths: [] as readonly string[] }
      })
    calls.set(callID, entry)
    void entry.then((value) => {
      if (value.card === undefined && value.paths.length === 0 && calls.get(callID) === entry) calls.delete(callID)
    })
  }
  const after: NonNullable<Hooks["tool.execute.after"]> = async ({ sessionID, callID }, output) => {
    const calls = pending.get(sessionID)
    const pendingEntry = calls?.get(callID)
    if (pendingEntry === undefined) return
    calls?.delete(callID)
    const { card, paths } = await pendingEntry
    for (const path of paths) injector.invalidate(path)
    if (card !== undefined) output.output = `${card}\n\n${output.output}`
  }
  return { before, after, forget }
}
