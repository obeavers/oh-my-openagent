import { probeAtomic, spawnAtomicProcess } from "../../../../../atomic-core/src/index"
import type { ResolvedOmoAtomicPolicy } from "../../../../../omo-config-core/src/index"

export function codexAtomicEnvironment(): Readonly<Record<string, string>> {
  return Object.fromEntries(
    Object.entries(process.env).flatMap(([key, value]) => (value === undefined ? [] : [[key, value]])),
  )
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

export function codexRecordingState(policy: ResolvedOmoAtomicPolicy): "disabled" | "recording_owner_unknown" {
  // A separate server's cwd inventory cannot see the calling thread's trusted session hooks.
  return policy.settings.recording.enabled ? "recording_owner_unknown" : "disabled"
}
