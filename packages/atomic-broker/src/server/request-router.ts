import { realpath } from "node:fs/promises"
import { join } from "node:path"
import { createHash } from "node:crypto"
import { AtomicError, locateAtomicRepository } from "@oh-my-opencode/atomic-core"
import type { BrokerPaths } from "../protocol/broker-paths"
import { inside } from "../protocol/broker-paths"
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
    recording: Awaited<ReturnType<typeof createRecordingHost>>
  },
) {
  const mismatch = () =>
    new AtomicError("ownership_mismatch", { operation: "broker checkout", sideEffectsPossible: false })
  async function locate(path: string) {
    const cwd = await realpath(path)
    const location = await locateAtomicRepository(cwd)
    if (!location || location.repository !== paths.repository) throw mismatch()
    const checkout = location.checkout
    if (checkout !== paths.repository) {
      const root = join(paths.home, ".omo", "atomic", "wt", createHash("sha256").update(paths.repository).digest("hex"))
      if (!inside(root, checkout) || !/^atomic-[a-f0-9]{32}\/tree$/.test(checkout.slice(root.length + 1)))
        throw mismatch()
    }
    return { cwd, checkout }
  }
  return async (request: BrokerRequest, signal: AbortSignal) => {
    switch (request.method) {
      case "atomic/probe":
        return svc.probe.read((await locate(request.params.cwd)).cwd, request.params.refresh)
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
      case "atomic/record.flush":
        return svc.recording.flush(request.params, signal)
      case "atomic/health":
        return svc.recording.health(request.params.sessionId)
      default:
        throw new AtomicError("invalid_input", { operation: "method", sideEffectsPossible: false })
    }
  }
}
