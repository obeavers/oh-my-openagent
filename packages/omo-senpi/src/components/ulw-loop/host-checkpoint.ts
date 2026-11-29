import { Type, type Static } from "@sinclair/typebox"
import { Value } from "@sinclair/typebox/value"
import { AtomicCompletionBlocked, type AtomicWorkspaceService } from "@oh-my-opencode/atomic-core"
import { createAgentToolkit } from "../../../../omo-codex/plugin/components/ulw-loop/src/sdk.js"
import { UlwLoopError } from "../../../../omo-codex/plugin/components/ulw-loop/src/runtime.js"
import type { SenpiExtensionAPI } from "../../extension/types"
import { readAtomicSession } from "../atomic/session"

const checkpoint = Type.Object(
  {
    goalId: Type.String({ minLength: 1 }),
    status: Type.Literal("complete"),
    evidence: Type.String({ minLength: 1 }),
    codexGoalJson: Type.Optional(Type.String()),
    qualityGateJson: Type.Optional(Type.String()),
    // The SDK's mutation form may say so explicitly; printTemplate:true never reaches the host.
    printTemplate: Type.Optional(Type.Literal(false)),
  },
  { additionalProperties: false },
)

export function registerHostCheckpoint(
  pi: SenpiExtensionAPI,
  cwd: string,
  completion: () => Promise<AtomicWorkspaceService["completion"]>,
) {
  pi.registerTool({
    name: "omo_checkpoint_loop",
    label: "Checkpoint loop",
    description: "Complete a checkpoint in the current session’s validated loop plan.",
    exposure: "eval",
    parameters: checkpoint,
    kernelPrelude: {
      javascript: "globalThis.omoCheckpointLoop = async (args) => (await tool.omo_checkpoint_loop(args)).details",
      exports: ["omoCheckpointLoop"],
    },
    async execute(_id: string, args: Static<typeof checkpoint>, _signal: unknown, _update: unknown, host: unknown) {
      const session = readAtomicSession(host)
      if (!session || session.cwd !== cwd || !Value.Check(checkpoint, args)) {
        throw new UlwLoopError("Invalid session or checkpoint.", "ULW_LOOP_ARGUMENT_INVALID")
      }
      const toolkit = createAgentToolkit(
        { cwd, sessionId: session.id, surface: "omo-senpi" },
        {
          hooks: {
            async completeAtomic(intent, commit) {
              try {
                await (await completion()).complete(intent, commit)
              } catch (error) {
                if (!(error instanceof AtomicCompletionBlocked)) throw error
                throw new UlwLoopError(error.message, "ULW_LOOP_ATOMIC_COMPLETION_BLOCKED")
              }
            },
          },
        },
      )
      const details = await toolkit.checkpoint(args)
      return { content: [{ type: "text", text: JSON.stringify(details) }], details }
    },
  })
}
