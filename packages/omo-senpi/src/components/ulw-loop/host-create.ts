import { Type, type Static } from "@sinclair/typebox"
import { Value } from "@sinclair/typebox/value"
import { createAgentToolkit } from "../../../../omo-codex/plugin/components/ulw-loop/src/sdk.js"
import type { SenpiExtensionAPI } from "../../extension/types"
import { readAtomicSession } from "../atomic/session"

const input = Type.Object(
  {
    brief: Type.String({ minLength: 1 }),
    force: Type.Optional(Type.Boolean()),
    codexGoalMode: Type.Optional(Type.Union([Type.Literal("aggregate"), Type.Literal("per_story")])),
    validationBatchesJson: Type.Optional(Type.String()),
  },
  { additionalProperties: false },
)

export function registerHostPlanCreation(
  pi: SenpiExtensionAPI,
  cwd: string,
  bind: (sessionId: string, title: string) => Promise<string | undefined>,
) {
  pi.registerTool({
    name: "omo_create_loop_plan",
    label: "Create loop plan",
    description: "Create the current session's validated loop plan.",
    exposure: "eval",
    parameters: input,
    kernelPrelude: {
      javascript: "globalThis.omoCreateLoopPlan = async (args) => (await tool.omo_create_loop_plan(args)).details",
      exports: ["omoCreateLoopPlan"],
    },
    async execute(_id: string, args: Static<typeof input>, _signal: unknown, _update: unknown, eventCtx: unknown) {
      const session = readAtomicSession(eventCtx)
      if (!session || session.cwd !== cwd || !Value.Check(input, args)) throw new Error("Invalid session or loop plan")
      const toolkit = createAgentToolkit(
        { cwd, sessionId: session.id, surface: "omo-senpi" },
        { hooks: { kickoff: (title) => bind(session.id, title) } },
      )
      const details = await toolkit.createGoals(args)
      return { content: [{ type: "text", text: JSON.stringify(details) }], details }
    },
  })
}
