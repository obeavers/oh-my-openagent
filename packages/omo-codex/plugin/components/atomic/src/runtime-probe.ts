import { basename } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { fileURLToPath } from "node:url"
import { connectAtomicBackend, type AtomicBackend } from "../../../../../atomic-broker/src/index"
import { atomicEnvironment, probeAtomic, spawnAtomicProcess } from "../../../../../atomic-core/src/index"
import { resolveOmoProfileName, type ResolvedOmoAtomicPolicy } from "../../../../../omo-config-core/src/index"

export function codexAtomicEnvironment(): Readonly<Record<string, string>> {
  return atomicEnvironment(process.env)
}

/** The bundled `dist/cli.js`, whether this module runs inside that bundle or from `src/`. */
export function codexAtomicCliPath(): string {
  const here = fileURLToPath(import.meta.url)
  return basename(here) === "cli.js" ? here : fileURLToPath(new URL("../dist/cli.js", import.meta.url))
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
            args: [codexAtomicCliPath(), "broker", "daemon", ...(profile ? [`--profile=${profile}`] : [])],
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
      if (backend) {
        // An unreferenced budget timer: a connect that never settles cannot keep the hook process alive.
        await Promise.race([
          backend.then(
            () => undefined,
            () => undefined,
          ),
          delay(250, undefined, { ref: false }),
        ])
      }
      closeSettled = true
      const target = active
      active = undefined
      await target?.close({ timeoutMs: 250 })
    },
  }
}
export type CodexBackendInvocation = ReturnType<typeof codexBackendInvocation>

export type CodexRecordingRuntime = {
  readonly platform?: NodeJS.Platform
  readonly capabilities?: { readonly recording: boolean }
  readonly identity?: "present" | "missing"
  readonly backendMode?: "broker" | "direct"
  readonly hasRecordingPort?: boolean
}

export type CodexRecordingState =
  "disabled" | "external" | "unavailable" | "recording_owner_conflict" | "recording_owner_unknown" | "omo"

export function codexRecordingState(
  policy: ResolvedOmoAtomicPolicy,
  hookInstalledAgents: readonly string[] = [],
  runtime?: CodexRecordingRuntime,
): CodexRecordingState {
  if (!policy.settings.recording.enabled) return "disabled"
  if (policy.settings.recording.owner === "external") return "external"
  if (
    runtime?.platform === "win32" ||
    runtime?.capabilities?.recording === false ||
    runtime?.identity === "missing" ||
    runtime?.backendMode === "direct" ||
    runtime?.hasRecordingPort === false
  ) {
    return "unavailable"
  }
  // Explicit owner="omo" opts an interactive Codex thread into broker recording
  // unless Atomic's native Codex hook is also installed (an explicit owner conflict).
  if (policy.settings.recording.owner === "omo") {
    return hookInstalledAgents.includes("codex") ? "recording_owner_conflict" : "omo"
  }
  // A separate server's cwd inventory cannot see the calling thread's trusted session hooks.
  return "recording_owner_unknown"
}
