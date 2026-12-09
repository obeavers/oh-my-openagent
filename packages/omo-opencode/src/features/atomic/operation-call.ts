import { AtomicError } from "@oh-my-opencode/atomic-core"
import { createRuntimeAtomicDistillation } from "./distill"
import type { ActiveAtomicRuntime } from "./runtime"

export function atomicFailure(error: AtomicError) {
  return {
    error: {
      code: error.code,
      message: error.message,
      recovery: error.recovery,
      retryable: error.retryable,
      sideEffectsPossible: error.sideEffectsPossible,
      diagnostic: error.diagnostic,
    },
  }
}

type OperationRuntime = Pick<
  ActiveAtomicRuntime,
  "scope" | "sessionOperations" | "workspaceService" | "workspaceActive" | "saveIntent" | "mutationRefusal"
>

type OperationRequest = {
  readonly name: string
  readonly input: unknown
  readonly sessionID: string
  readonly directory: string
  readonly abort?: AbortSignal
  readonly writes: boolean
  readonly teamIsolationEnabled: boolean
}

export async function executeAtomicOperation(runtime: OperationRuntime, request: OperationRequest): Promise<string> {
  const { name, input, sessionID, abort } = request
  try {
    const scope = await runtime.scope(request.directory, abort)
    const operations = await runtime.sessionOperations(sessionID)
    const previousIntent = operations.assignedIntent()
    const release =
      request.writes && (scope.workspace || runtime.workspaceActive)
        ? await (
            await runtime.workspaceService()
          ).acquireRecordingLock({
            checkout: scope.repository,
            timeoutMs: 5000,
            signal: abort ?? AbortSignal.timeout(5000),
          })
        : undefined
    const child = scope.workspace?.owner.child
    let result: Awaited<ReturnType<typeof operations.execute>>
    try {
      result = await operations.execute({
        tool: name,
        input,
        scope,
        signal: abort,
        ownedSandbox: child?.kind === "host-session" && child.session_path === sessionID,
      })
    } finally {
      release?.()
    }
    const currentIntent = operations.assignedIntent()
    if (currentIntent !== undefined && currentIntent !== previousIntent) {
      try {
        await runtime.saveIntent(sessionID, currentIntent)
      } catch {
        return JSON.stringify({
          result,
          ...atomicFailure(
            new AtomicError("operation_indeterminate", {
              operation: "persist intent assignment",
              sideEffectsPossible: true,
            }),
          ),
        })
      }
    }
    if (result && typeof result === "object" && "error" in result && result.error instanceof AtomicError) {
      return JSON.stringify({ ...result, ...atomicFailure(result.error) })
    }
    if (
      name === "atomic_intent" &&
      runtime.mutationRefusal === undefined &&
      scope.workspace === undefined &&
      typeof input === "object" &&
      input !== null &&
      "operation" in input &&
      input.operation === "submit_review" &&
      "ready" in runtime
    ) {
      const submittedId = "intent_id" in input && typeof input.intent_id === "string" ? input.intent_id : currentIntent
      if (submittedId !== undefined) {
        await createRuntimeAtomicDistillation(runtime as ActiveAtomicRuntime).onIntentSubmitted(submittedId, sessionID)
      }
    }
    return JSON.stringify(result ?? null)
  } catch (error) {
    if (!(error instanceof AtomicError)) throw error
    return JSON.stringify(atomicFailure(error))
  }
}

/** `/rewind`: the guarded undo of the session's last operation. Typing the command is the user's approval. */
export function rewindAtomicSession(
  runtime: OperationRuntime,
  request: Pick<OperationRequest, "sessionID" | "directory" | "teamIsolationEnabled">,
): Promise<string> {
  if (runtime.mutationRefusal !== undefined) {
    return Promise.resolve(
      JSON.stringify(
        atomicFailure(new AtomicError(runtime.mutationRefusal, { operation: "atomic_op", sideEffectsPossible: false })),
      ),
    )
  }
  return executeAtomicOperation(runtime, { ...request, name: "atomic_op", input: { operation: "undo" }, writes: true })
}

const REVIEW_VALUE_FLAGS: Readonly<Record<string, string>> = {
  "--from": "from",
  "--to": "to",
  "--view": "view",
  "--intent": "intent",
  "--change": "change",
  "--turn": "turn",
  "--findings": "findings",
  "--risk-profile": "risk_profile",
  "--risk_profile": "risk_profile",
}

const REVIEW_BOOLEAN_FLAGS: Readonly<Record<string, string>> = {
  "--details": "details",
  "--html": "html",
}

function tokenizeCommandArgs(raw: string): string[] {
  const tokens: string[] = []
  let current = ""
  let quote: '"' | "'" | undefined
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]
    if (quote !== undefined) {
      if (ch === quote) quote = undefined
      else current += ch
    } else if (ch === '"' || ch === "'") {
      quote = ch
    } else if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current)
        current = ""
      }
    } else {
      current += ch
    }
  }
  if (current.length > 0) tokens.push(current)
  return tokens
}

export function parseAtomicReviewCommandArgs(rawArgs?: string): Record<string, unknown> {
  const parsed: Record<string, unknown> = {}
  const trimmed = rawArgs?.trim()
  if (!trimmed) return parsed
  const tokens = tokenizeCommandArgs(trimmed)
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]
    const eqIndex = token.indexOf("=")
    if (token.startsWith("--") && eqIndex !== -1) {
      const flag = token.slice(0, eqIndex)
      const value = token.slice(eqIndex + 1)
      const key = REVIEW_VALUE_FLAGS[flag]
      if (!key || value.length === 0) {
        throw new AtomicError("invalid_input", {
          operation: "atomic_vcs",
          sideEffectsPossible: false,
          message: `Unsupported or empty /atomic-review option: ${token}`,
        })
      }
      parsed[key] = value
      continue
    }
    const boolKey = REVIEW_BOOLEAN_FLAGS[token]
    if (boolKey !== undefined) {
      parsed[boolKey] = true
      continue
    }
    const valueKey = REVIEW_VALUE_FLAGS[token]
    if (valueKey !== undefined) {
      const next = tokens[i + 1]
      if (next === undefined || next.startsWith("--")) {
        throw new AtomicError("invalid_input", {
          operation: "atomic_vcs",
          sideEffectsPossible: false,
          message: `Missing value for /atomic-review option: ${token}`,
        })
      }
      parsed[valueKey] = next
      i++
      continue
    }
    if (!token.startsWith("-") && parsed.view === undefined) {
      parsed.view = token
      continue
    }
    throw new AtomicError("invalid_input", {
      operation: "atomic_vcs",
      sideEffectsPossible: false,
      message: `Unsupported /atomic-review argument: ${token}`,
    })
  }
  return parsed
}

/** `/atomic-review`: runs the read-only Atomic semantic review report for the session's workspace. */
export function reviewAtomicSession(
  runtime: OperationRuntime,
  request: Pick<OperationRequest, "sessionID" | "directory" | "teamIsolationEnabled"> & { readonly rawArgs?: string },
): Promise<string> {
  let reviewInput: Record<string, unknown>
  try {
    reviewInput = parseAtomicReviewCommandArgs(request.rawArgs)
  } catch (error) {
    if (error instanceof AtomicError) return Promise.resolve(JSON.stringify(atomicFailure(error)))
    throw error
  }
  return executeAtomicOperation(runtime, {
    sessionID: request.sessionID,
    directory: request.directory,
    teamIsolationEnabled: request.teamIsolationEnabled,
    name: "atomic_vcs",
    input: { operation: "review", ...reviewInput },
    writes: false,
  })
}
