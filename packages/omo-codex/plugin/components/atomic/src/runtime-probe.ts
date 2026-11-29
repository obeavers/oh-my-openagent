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

export function codexBackendInvocation() {
  const profile = resolveOmoProfileName()
  let backend: Promise<AtomicBackend> | undefined
  return {
    get(cwd: string, policy: ResolvedOmoAtomicPolicy, signal?: AbortSignal) {
      backend ??= connectAtomicBackend({
        brokerDirectory: process.env.OMO_ATOMIC_BROKER_DIR,
        cwd,
        policy,
        signal,
        environment: codexAtomicEnvironment(),
        platform: process.platform,
        spawn: spawnAtomicProcess,
        readyTimeoutMs: 1500,
        daemon: {
          executable: process.execPath,
          args: [fileURLToPath(import.meta.url), "broker", "daemon", ...(profile ? [`--profile=${profile}`] : [])],
        },
      })
      return backend
    },
    async close() {
      await backend?.then(
        (b) => b.close({ timeoutMs: 250 }),
        () => undefined,
      )
    },
  }
}
export type CodexBackendInvocation = ReturnType<typeof codexBackendInvocation>

export function codexRecordingState(policy: ResolvedOmoAtomicPolicy): "disabled" | "recording_owner_unknown" {
  // A separate server's cwd inventory cannot see the calling thread's trusted session hooks.
  return policy.settings.recording.enabled ? "recording_owner_unknown" : "disabled"
}
