import type { createMergeQueue } from "./merge-queue"
import { AtomicError } from "@oh-my-opencode/atomic-core"
import { checkoutLocation } from "./checkout-location"
import type { BrokerPaths } from "../protocol/broker-paths"
import type { BrokerRequest } from "../protocol/wire-schema"
import type { createScopeCache } from "./scope-cache"
import type { createProbeCache } from "./probe-cache"
import type { createContextCache } from "./context-cache"
import type { createExecHandler } from "./exec-handler"
import type { createRecordingHost } from "./recording-host"
export function createRequestRouter(
  paths: BrokerPaths,
  svc: {
    probe: ReturnType<typeof createProbeCache>
    scope: ReturnType<typeof createScopeCache>
    context: ReturnType<typeof createContextCache>
    exec: ReturnType<typeof createExecHandler>
    merge: ReturnType<typeof createMergeQueue>
    recording: Awaited<ReturnType<typeof createRecordingHost>>
  },
) {
  const mismatch = () =>
    new AtomicError("ownership_mismatch", { operation: "broker checkout", sideEffectsPossible: false })
  const locate = (cwd: string) => checkoutLocation(paths, cwd)
  return async (request: BrokerRequest, signal: AbortSignal) => {
    switch (request.method) {
      case "atomic/run.inspect":
        return svc.merge.inspect(request.params.workspace)
      case "atomic/run.integrate":
        return svc.merge.enqueue(request.params.workspace)
      case "atomic/probe":
        await locate(request.params.cwd)
        return svc.probe.read(paths.repository, request.params.refresh)
      case "atomic/scope":
        return svc.scope.read((await locate(request.params.cwd)).cwd)
      case "atomic/context": {
        const { cwd } = await locate(request.params.cwd)
        return svc.context.read({ ...request.params, cwd }, await svc.scope.read(cwd), signal)
      }
      case "atomic/context.invalidate":
        if (request.params.repository !== paths.repository) throw mismatch()
        svc.scope.invalidate()
        svc.context.invalidate()
        return {}
      case "atomic/exec": {
        const { cwd, checkout } = await locate(request.params.cwd)
        return svc.exec(request.params.command, cwd, checkout, signal)
      }
      case "atomic/record": {
        const { session, event, eventId } = request.params
        const { checkout, cwd } = await locate(session.cwd)
        if (session.checkout !== checkout || session.repository !== paths.repository) throw mismatch()
        return { admission: await svc.recording.record({ ...session, cwd }, event, eventId) }
      }
      case "atomic/record.settle":
        if ((await locate(request.params.cwd)).checkout !== paths.repository) throw mismatch()
        return svc.recording.settleParent(request.params)
      case "atomic/record.flush":
        return svc.recording.flush(request.params, signal)
      case "atomic/health":
        return svc.recording.health(request.params.sessionId)
      default:
        throw new AtomicError("invalid_input", { operation: "method", sideEffectsPossible: false })
    }
  }
}
