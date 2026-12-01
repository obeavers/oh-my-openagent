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
      const submittedId =
        "intent_id" in input && typeof input.intent_id === "string" ? input.intent_id : currentIntent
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
