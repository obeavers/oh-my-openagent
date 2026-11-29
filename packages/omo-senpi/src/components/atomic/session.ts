import { Type } from "@sinclair/typebox"
import { Value } from "@sinclair/typebox/value"

const hostModel = Type.Object({ id: Type.String(), provider: Type.String() })
const hostSession = Type.Object({
  getSessionId: Type.Function([], Type.String()),
  getEntries: Type.Function([], Type.Array(Type.Unknown())),
  getBranch: Type.Function([], Type.Array(Type.Unknown())),
})
const surface = Type.Object({
  cwd: Type.String(),
  agentDir: Type.String(),
  sessionManager: hostSession,
  loadedExtensionPaths: Type.Optional(Type.Readonly(Type.Array(Type.String()))),
  model: Type.Optional(hostModel),
})

const ASSIGNMENT = "omo-atomic:intent"
const assignment = Type.Object({
  type: Type.Literal("custom"),
  customType: Type.Literal(ASSIGNMENT),
  data: Type.String(),
})
const userMessage = Type.Object({
  type: Type.Literal("message"),
  id: Type.String(),
  message: Type.Object({ role: Type.Literal("user") }),
})

export function readAtomicSession(input: unknown) {
  if (!Value.Check(surface, input)) return undefined
  return {
    id: input.sessionManager.getSessionId(),
    cwd: input.cwd,
    agentDir: input.agentDir,
    extensions: input.loadedExtensionPaths,
    model: input.model?.id,
    provider: input.model?.provider,
    assignedIntent: () => input.sessionManager.getEntries().findLast((entry) => Value.Check(assignment, entry))?.data,
    userTurn: () => {
      const entries = input.sessionManager.getBranch().filter((entry) => Value.Check(userMessage, entry))
      const latest = entries.at(-1)
      return latest === undefined ? undefined : { id: latest.id, number: entries.length }
    },
  }
}

export const atomicAssignmentEntry = ASSIGNMENT
