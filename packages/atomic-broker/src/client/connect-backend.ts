import { setTimeout as delay } from "node:timers/promises"
import type { OmoAtomicContextSettings } from "@oh-my-opencode/omo-config-core"
import {
  atomicEnvironment,
  atomicHome,
  AtomicError,
  createCliTransport,
  AtomicWorkspaceDescriptorSchema,
  type AtomicWorkspaceDescriptor,
  createAtomicContextService,
  createAtomicRecordingGuard,
  createLocalRecordingPort,
  locateAtomicRepository,
  locateRegisteredAtomicWorkspace,
  ownsRunCheckout,
  probeAtomic,
  resolveAtomicExecutable,
  type AtomicProbeOptions,
  type AtomicProbe,
  type AtomicRecordingPort,
  type AtomicRecordingJournal,
  type AtomicContextService,
} from "@oh-my-opencode/atomic-core"
import {
  ensureDaemonRunning,
  ensureDaemonDirectories,
  probeDaemon,
  spawnDaemonProcess,
} from "@oh-my-opencode/daemon-core"
import { brokerPaths } from "../protocol/broker-paths"
import { ownsRemediationCheckout } from "../protocol/remediation-checkout"
import {
  Scope,
  Health,
  Ping,
  ATOMIC_BROKER_PROTOCOL_VERSION as VERSION,
  type AtomicRecorderHealth,
} from "../protocol/wire-schema"
import { resolveAtomicBrokerMode } from "./broker-mode"
import { createBrokerConnection } from "./broker-connection"
import { brokerContext, type ContextWarn } from "./broker-context"
import { brokerProbe } from "./broker-probe"
import { createBrokerRecordingPort } from "./broker-recording"
import { createBrokerTransport } from "./broker-transport"
import { createReactorCircuitBreaker, createReactorTransport } from "../transport/reactor-transport"
export type AtomicBackend = {
  inspectRunChild?: (workspace: string) => Promise<unknown>
  integrateRunChild?: (id: string) => Promise<AtomicWorkspaceDescriptor>
  mode: "broker" | "direct"
  probe: AtomicProbe
  scope: (
    cwd: string,
    signal?: AbortSignal,
  ) => Promise<{ repository: string; cwd: string; view: string; state: string; clean: boolean; needsReindex: boolean }>
  context: (policy: OmoAtomicContextSettings, warn: ContextWarn) => AtomicContextService
  recording?: AtomicRecordingPort
  health: (sessionId?: string) => Promise<AtomicRecorderHealth>
  close: (budget: { timeoutMs: number }) => Promise<void>
}
const DAEMON_CONFIG_ENV_KEYS = ["OMO_CONFIG_HOME", "OMO_CONFIG_PATH", "OMO_PROFILE", "CODEX_HOME"] as const
type Options = AtomicProbeOptions & {
  brokerDirectory?: string
  profile?: string
  daemonEnvironment?: Readonly<Record<string, string | undefined>>
  localJournal?: () => Promise<AtomicRecordingJournal & { close(): void }>
  daemon: { executable: string; args: readonly string[] }
  readyTimeoutMs?: number
}
function mergeDaemonEnvironment(
  base: Readonly<Record<string, string>>,
  source?: Readonly<Record<string, string | undefined>>,
) {
  if (!source) return base
  const env: Record<string, string> = { ...base }
  for (const key of DAEMON_CONFIG_ENV_KEYS) {
    const value = source[key]
    if (value !== undefined) env[key] = value
  }
  return env
}
async function direct(o: Options): Promise<AtomicBackend> {
  const probe = await probeAtomic(o),
    ready = () => {
      if (probe.kind === "ready") return probe
      throw probe.kind === "unavailable"
        ? probe.error
        : new AtomicError("unauthorized", { operation: "backend", sideEffectsPossible: false })
    }
  let recording: ReturnType<typeof createLocalRecordingPort> | undefined
  const contexts = new Set<AtomicContextService>()
  if (probe.kind === "ready" && probe.capabilities.recording && o.policy.settings.recording.enabled) {
    const loc = await locateAtomicRepository(o.cwd).catch(() => undefined)
    const repository = loc?.repository ?? probe.repositoryRoot
    const { recordingLock } = await createAtomicRecordingGuard({
      client: probe.client,
      repository,
      home: atomicHome(o.environment),
      sandboxRoot: o.policy.settings.isolation.sandbox_root,
    })
    const journal = await o.localJournal?.()
    recording = createLocalRecordingPort({
      journal,
      closeJournal: journal?.close,
      client: probe.client,
      repository,
      acquireLock: recordingLock,
      invalidateContext: (repo) => {
        for (const c of contexts) c.invalidate(repo)
      },
      warn: () => {},
    })
  }
  return {
    mode: "direct",
    probe,
    recording,
    async scope(cwd, signal) {
      const client = ready().client
      if (typeof client.viewList === "function") {
        const list = await client.viewList({ cwd, signal })
        const current = list.views.find((entry) => entry.name === list.current_view)
        return {
          repository: list.repository_root,
          cwd,
          view: list.current_view,
          state: current?.state ?? "",
          clean: true,
          needsReindex: false,
        }
      }
      const s = await client.status({ cwd, signal })
      return {
        repository: s.repository_root,
        cwd,
        view: s.view,
        state: s.state,
        clean: s.clean,
        needsReindex: s.needs_reindex,
      }
    },
    context: (policy, warn) => {
      const c = createAtomicContextService({ client: ready().client, policy, warn })
      contexts.add(c)
      return c
    },
    async health(sessionId) {
      return {
        healthy: probe.kind === "ready" && ((await recording?.healthy(sessionId)) ?? true),
        broker: probe.kind === "ready" ? "ok" : "unreachable",
        journal: { queued: 0, inFlight: 0, parked: 0, abandoned: 0, refused: 0 },
      }
    },
    async close(budget) {
      await recording?.close(budget)
    },
  }
}
export async function connectAtomicBackend(o: Options): Promise<AtomicBackend> {
  if (
    !o.policy.settings.enabled ||
    !o.policy.authorized ||
    resolveAtomicBrokerMode({ settings: o.policy.settings, platform: o.platform }) === "direct"
  )
    return direct(o)
  const loc = await locateAtomicRepository(o.cwd)
  if (!loc) return direct(o)
  const sandboxRoot = o.policy.settings.isolation.sandbox_root
  const home = atomicHome(o.environment)
  if (
    loc.checkout !== loc.repository &&
    !(await ownsRunCheckout({
      home,
      repository: loc.repository,
      checkout: loc.checkout,
      sandboxRoot,
    })) &&
    !(await ownsRemediationCheckout({
      home,
      repository: loc.repository,
      checkout: loc.checkout,
      sandboxRoot,
    }))
  ) {
    const registration = await locateRegisteredAtomicWorkspace({
      home,
      cwd: o.cwd,
      sandboxRoot,
    })
    if (
      registration.kind !== "registered" ||
      registration.descriptor.repository_root !== loc.repository ||
      registration.descriptor.sandbox_dir !== loc.checkout
    ) {
      throw new AtomicError("ownership_mismatch", { operation: "broker checkout", sideEffectsPossible: false })
    }
  }
  const binaryPath = o.policy.settings.binary_path,
    requested = o.policy.settings.broker.transport,
    paths = await brokerPaths({
      repository: loc.repository,
      binaryPath,
      sandboxRoot,
      profile: o.profile,
      environment: o.brokerDirectory ? { ...o.environment, OMO_ATOMIC_BROKER_DIR: o.brokerDirectory } : o.environment,
    })
  const environment = atomicEnvironment(o.environment)
  const brokerDirectory = o.brokerDirectory ?? o.environment.OMO_ATOMIC_BROKER_DIR
  if (brokerDirectory) environment.OMO_ATOMIC_BROKER_DIR = brokerDirectory
  const daemonEnv = mergeDaemonEnvironment(environment, o.daemonEnvironment)
  let connectSignal: AbortSignal | undefined = o.signal
  const ensure = () =>
    ensureDaemonRunning(
      paths,
      {
        probe: (p, s, remainingMs) =>
          probeDaemon(p, VERSION, Math.max(1, Math.min(500, remainingMs ?? o.readyTimeoutMs ?? 5000)), s),
        now: Date.now,
        sleep: (ms, s) => delay(ms, undefined, { signal: s }),
        spawnDaemon() {
          ensureDaemonDirectories(paths)
          spawnDaemonProcess({
            executable: o.daemon.executable,
            args: [
              ...o.daemon.args,
              `--repository=${loc.repository}`,
              ...(binaryPath ? [`--binary-path=${binaryPath}`] : []),
              ...(sandboxRoot ? [`--sandbox-root=${sandboxRoot}`] : []),
              ...(o.profile && !o.daemon.args.some((arg) => arg.startsWith("--profile="))
                ? [`--profile=${o.profile}`]
                : []),
              ...(requested === "cli" ? [] : [`--transport=${requested}`]),
            ],
            env: daemonEnv,
            logPath: paths.log,
          })
        },
      },
      { readyTimeoutMs: o.readyTimeoutMs, signal: connectSignal },
    )
  let connection = createBrokerConnection(paths, ensure)
  try {
    let ping = Ping.parse(await connection.request("omo/ping", {}, { signal: o.signal }))
    if (ping.broker.repository !== loc.repository)
      throw new AtomicError("ownership_mismatch", { operation: "broker ping", sideEffectsPossible: false })
    if (VERSION < ping.broker.protocol.min) {
      connection.close()
      return direct(o)
    }
    if (VERSION > ping.broker.protocol.max || (ping.broker.transport?.requested ?? "cli") !== requested) {
      await connection.request("omo/retire", {}, { signal: o.signal })
      connection.close()
      const deadline = Date.now() + (o.readyTimeoutMs ?? 5000)
      while (await probeDaemon(paths, VERSION, 250, o.signal)) {
        if (Date.now() >= deadline) return direct(o)
        await delay(50, undefined, { signal: o.signal })
      }
      connection = createBrokerConnection(paths, ensure)
      ping = Ping.parse(await connection.request("omo/ping", {}, { signal: o.signal }))
      if (
        ping.broker.repository !== loc.repository ||
        VERSION < ping.broker.protocol.min ||
        VERSION > ping.broker.protocol.max
      ) {
        connection.close()
        return direct(o)
      }
    }
    const executable = await resolveAtomicExecutable({
      binaryPath,
      pathValue: environment.PATH ?? environment.Path,
      cwd: o.cwd,
      platform: o.platform,
    })
    if (!executable) {
      connection.close()
      return direct(o)
    }
    const binding = { executable, environment, spawn: o.spawn }
    const service = ping.broker.transport?.active === "reactor" ? ping.broker.transport.environment : undefined
    const cliTransport = createCliTransport(binding)
    const fallbackTransport =
      service === undefined
        ? cliTransport
        : createReactorCircuitBreaker({ reactor: createReactorTransport(binding, service), cli: cliTransport })
            .transport
    const transport = createBrokerTransport(connection, fallbackTransport)
    const probe = await brokerProbe(connection, o.cwd, { transport, environment, spawn: o.spawn }, o.signal)
    connectSignal = undefined
    const recording =
      probe.kind === "ready" && probe.capabilities.recording && o.policy.settings.recording.enabled
        ? createBrokerRecordingPort(connection, paths.inbox, {
            settleTimeoutMs: o.policy.settings.recording.timeout_ms,
          })
        : undefined
    return {
      mode: "broker",
      inspectRunChild: (workspace) => connection.request("atomic/run.inspect", { workspace }),
      integrateRunChild: async (workspace) =>
        AtomicWorkspaceDescriptorSchema.parse(
          await connection.request("atomic/run.integrate", { workspace }, { mutation: true, timeoutMs: 120000 }),
        ),
      probe,
      recording,
      async scope(cwd, signal) {
        return { ...Scope.parse(await connection.request("atomic/scope", { cwd }, { signal })), cwd }
      },
      context: (policy, warn) => {
        if (probe.kind !== "ready")
          throw new AtomicError("unauthorized", { operation: "context", sideEffectsPossible: false })
        return brokerContext(
          connection,
          createAtomicContextService({ client: probe.client, policy, warn }),
          policy,
          warn,
        )
      },
      async health(sessionId) {
        return Health.parse(await connection.request("atomic/health", { sessionId }))
      },
      async close(budget) {
        try {
          await recording?.close(budget)
        } finally {
          connection.close()
        }
      },
    }
  } catch (e) {
    connection.close()
    if (o.signal?.aborted) throw e
    if (e instanceof AtomicError && e.code === "broker_unavailable") return direct(o)
    throw e
  }
}
