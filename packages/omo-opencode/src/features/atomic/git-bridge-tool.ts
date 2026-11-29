import { homedir } from "node:os"
import {
  AtomicError,
  atomicOperationMutates,
  parseAtomicGitBridgeInput,
  runAtomicGitBridge,
} from "@oh-my-opencode/atomic-core"
import { OmoAtomicSettingsSchema, type OmoAtomicSettingsLayer } from "@oh-my-opencode/omo-config-core"
import { tool, type ToolDefinition } from "@opencode-ai/plugin"
import { atomicProcessOptions } from "./runtime"
import { atomicFailure } from "./operation-call"

const NAME = "atomic_git_bridge"

/** Registered only when the user enabled Atomic and its Git bridge; connects per call so import works before the repository is Atomic. */
export function createAtomicGitBridgeTools(layer: OmoAtomicSettingsLayer | undefined): Record<string, ToolDefinition> {
  if (layer?.enabled !== true || layer.git_bridge?.enabled !== true) return {}
  const settings = OmoAtomicSettingsSchema.parse(layer)
  return {
    [NAME]: tool({
      description:
        "Preview a Git history import, import it only with confirm: true, verify the Git checkout against the current Atomic view, or publish an owned omo-run draft view to a new local Git branch. Publishing never pushes and never writes the current branch.",
      args: {
        operation: tool.schema.enum(["preview", "import", "verify", "publish"]),
        confirm: tool.schema.boolean().optional(),
        view: tool.schema.string().optional(),
        branch: tool.schema.string().optional(),
      },
      async execute(input, ctx) {
        try {
          const request = parseAtomicGitBridgeInput(input)
          if (atomicOperationMutates(NAME, request)) {
            await ctx.ask({ permission: NAME, patterns: [ctx.directory], always: [], metadata: {} })
          }
          const result = await runAtomicGitBridge(
            {
              cwd: ctx.directory,
              signal: ctx.abort,
              home: homedir(),
              policy: { settings, authorized: true },
              ...atomicProcessOptions(),
            },
            request,
          )
          return JSON.stringify(result)
        } catch (error) {
          if (!(error instanceof AtomicError)) throw error
          return JSON.stringify(atomicFailure(error))
        }
      },
    }),
  }
}
