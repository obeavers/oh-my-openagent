import { setTimeout as delay } from "node:timers/promises"
import { fileURLToPath } from "node:url"
import { connectAtomicBackend, type AtomicBackend } from "../../../../../atomic-broker/src/index"
import { atomicEnvironment, probeAtomic, spawnAtomicProcess } from "../../../../../atomic-core/src/index"
import { resolveOmoProfileName, type ResolvedOmoAtomicPolicy } from "../../../../../omo-config-core/src/index"

export function codexAtomicEnvironment(): Readonly<Record<string, string>> {
  return atomicEnvironment(process.env)
}

export function probeCodexAtomic(cwd: string, policy: ResolvedOmoAtomicPolicy, signal?: AbortSignal) {
  return probeAtomic({
    cwd,
    policy,
    spawn: spawnAtomicProcess,
    platform: process.platform,
    environment: codexAtomicEnvironment(),
    signal,
  })
}

export function codexBackendInvocation(connect: typeof connectAtomicBackend = connectAtomicBackend) {
  const profile = resolveOmoProfileName()
  let backend: Promise<AtomicBackend> | undefined
  let active: AtomicBackend | undefined
  let connectController: AbortController | undefined
  let closeSettled = false
  return {
    get(cwd: string, policy: ResolvedOmoAtomicPolicy, signal?: AbortSignal) {
      if (!backend) {
        const controller = new AbortController()
        connectController = controller
        const effectiveSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal
        const pending = connect({
          brokerDirectory: process.env.OMO_ATOMIC_BROKER_DIR,
          cwd,
          policy,
          profile,
          signal: effectiveSignal,
          environment: codexAtomicEnvironment(),
          daemonEnvironment: process.env,
          platform: process.platform,
          spawn: spawnAtomicProcess,
          readyTimeoutMs: 1500,
          daemon: {
            executable: process.execPath,
            args: [fileURLToPath(import.meta.url), "broker", "daemon", ...(profile ? [`--profile=${profile}`] : [])],
          },
        }).then(
          (resolved) => {
            if (closeSettled) {
              void resolved.close({ timeoutMs: 250 }).catch(() => undefined)
            } else {
              active = resolved
            }
            return resolved
          },
          (error: unknown) => {
            if (backend === pending) backend = undefined
            if (connectController === controller) connectController = undefined
            throw error
          },
        )
        backend = pending
      }
      return backend
    },
    async close() {
      connectController?.abort()
      const current = backend
      if (current) {
        const budget = new AbortController()
        try {
          await Promise.race([
            current.then(
              () => undefined,
              () => undefined,
            ),
            delay(250, undefined, { signal: budget.signal }),
          ])
        } catch {
          // Ignore abort when the connect promise settles before the 250ms budget.
        } finally {
          budget.abort()
        }
      }
      closeSettled = true
      const target = active
      active = undefined
      await target?.close({ timeoutMs: 250 })
    },
  }
}
export type CodexBackendInvocation = ReturnType<typeof codexBackendInvocation>

export function codexRecordingState(policy: ResolvedOmoAtomicPolicy): "disabled" | "recording_owner_unknown" {
  // A separate server's cwd inventory cannot see the calling thread's trusted session hooks.
  return policy.settings.recording.enabled ? "recording_owner_unknown" : "disabled"
}
