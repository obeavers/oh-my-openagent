import { homedir } from "node:os"
import { Type } from "@sinclair/typebox"
import { AtomicError, runAtomicGitBridge, spawnAtomicProcess } from "@oh-my-opencode/atomic-core"
import type { OmoAtomicSettings } from "@oh-my-opencode/omo-config-core"
import type { SenpiExtensionAPI } from "../../extension/types"
import { readAtomicSession } from "./session"

const NAME = "atomic_git_bridge"
const text = Type.String({ minLength: 1 })

export type AtomicGitBridgeBinding = {
  readonly cwd: string
  readonly settings: OmoAtomicSettings
  readonly environment: Readonly<Record<string, string>>
}

/** Registered before the repository probe so `import` can adopt a Git repository that is not yet Atomic. */
export function registerAtomicGitBridgeTool(pi: SenpiExtensionAPI, binding: AtomicGitBridgeBinding): void {
  pi.registerTool({
    name: NAME,
    label: NAME,
    description:
      "Preview a Git history import, import it only with confirm: true, verify the Git checkout against the current Atomic view, or publish an owned Atomic workspace draft view (atomic-<id>) to a new local Git branch. Publishing never pushes and never writes the current branch.",
    parameters: Type.Object(
      {
        operation: Type.Union([
          Type.Literal("preview"),
          Type.Literal("import"),
          Type.Literal("verify"),
          Type.Literal("publish"),
        ]),
        confirm: Type.Optional(Type.Boolean()),
        view: Type.Optional(text),
        branch: Type.Optional(text),
      },
      { additionalProperties: false },
    ),
    executionMode: "sequential",
    async execute(_id: string, input: unknown, signal: AbortSignal | undefined, _update: unknown, eventCtx: unknown) {
      try {
        if (readAtomicSession(eventCtx)?.cwd !== binding.cwd) {
          throw new AtomicError("ownership_mismatch", { operation: NAME, sideEffectsPossible: false })
        }
        const result = await runAtomicGitBridge(
          {
            cwd: binding.cwd,
            signal,
            home: homedir(),
            policy: { settings: binding.settings, authorized: true },
            environment: binding.environment,
            platform: process.platform,
            spawn: spawnAtomicProcess,
          },
          input,
        )
        return { content: [{ type: "text", text: JSON.stringify(result) }], details: result }
      } catch (error) {
        if (!(error instanceof AtomicError)) throw error
        const details = {
          code: error.code,
          operation: error.operation,
          recovery: error.recovery,
          sideEffectsPossible: error.sideEffectsPossible,
        }
        return { content: [{ type: "text", text: JSON.stringify(details) }], details, isError: true }
      }
    },
  })
}
