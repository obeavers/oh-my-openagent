import { createMergeQueue } from "./merge-queue"
import { getProcessStartIdentity } from "@oh-my-opencode/isolation-core/process-identity"
import {
  writePrivateFile,
  setPrivateFileMode,
  acquireStartupLease,
  endpointIdentity,
  sameOwner,
  sameEndpoint,
  readDaemonOwner,
  writeDaemonOwner,
  pingDaemon,
  removeDaemonMetadataForOwner,
} from "@oh-my-opencode/daemon-core"
import {
  createAtomicClient,
  createCliTransport,
  readAtomicVersion,
  atomicEnvironment,
  resolveAtomicExecutable,
  spawnAtomicProcess,
  AtomicError,
} from "@oh-my-opencode/atomic-core"
import type { OmoAtomicBrokerTransport } from "@oh-my-opencode/omo-config-core"
import { brokerPaths } from "../protocol/broker-paths"
import { createReactorTransport, locateReactorService, reactorEnvironment } from "../transport/reactor-transport"
import { selectAtomicTransport } from "../transport/select-transport"
import { currentTransportHost } from "../transport/transport-prerequisite"
import { ATOMIC_BROKER_PROTOCOL_VERSION as VERSION } from "../protocol/wire-schema"
import { openJournal } from "./journal"
import { createCheckoutGate } from "./checkout-gate"
import { createRecordingHost } from "./recording-host"
import { createContextCache } from "./context-cache"
import { createProbeCache } from "./probe-cache"
import { createScopeCache } from "./scope-cache"
import { createExecHandler } from "./exec-handler"
import { createRequestRouter } from "./request-router"
import { listenBroker } from "./broker-server"
import { mayExitIdle } from "./idle-exit"
export async function runBrokerDaemon(input: {
  repository: string
  binaryPath?: string
  sandboxRoot?: string
  profile?: string
  transport?: OmoAtomicBrokerTransport
  environment: Readonly<Record<string, string>>
}) {
  const paths = await brokerPaths(input),
    lease = await acquireStartupLease(paths, (token) => pingDaemon(paths, VERSION, token), {
      readStartIdentity: getProcessStartIdentity,
    })
  let serviceReady = false,
    startupFailed = false
  let owner = lease.owner,
    closing = false
  let finish: () => void = () => {},
    fail: (error: unknown) => void = () => {}
  const stopped = new Promise<void>((resolve, reject) => {
    finish = resolve
    fail = reject
  })
  let server: Awaited<ReturnType<typeof listenBroker>> | undefined
  let timer: ReturnType<typeof setInterval> | undefined
  let recording: Awaited<ReturnType<typeof createRecordingHost>> | undefined
  let merge: ReturnType<typeof createMergeQueue> | undefined
  let journal: Awaited<ReturnType<typeof openJournal>> | undefined
  const retire = () => {
    void close().catch(fail)
  }
  async function close() {
    if (closing) return stopped
    closing = true
    clearInterval(timer)
    process.off("SIGTERM", retire)
    process.off("SIGINT", retire)
    try {
      await server?.close()
      await merge?.close()
      await recording?.close()
      await journal?.compact()
      removeDaemonMetadataForOwner(paths, owner)
      finish()
    } catch (e) {
      removeDaemonMetadataForOwner(paths, owner)
      fail(e)
      throw e
    }
  }
  try {
    const environment = atomicEnvironment(input.environment),
      executable = await resolveAtomicExecutable({
        binaryPath: input.binaryPath,
        pathValue: environment.PATH ?? environment.Path,
        cwd: paths.repository,
        platform: process.platform,
      })
    if (!executable)
      throw new AtomicError("binary_missing", { operation: "broker startup", sideEffectsPossible: false })
    const binding = { executable, environment, spawn: spawnAtomicProcess }
    const version = await readAtomicVersion(createCliTransport(binding), { cwd: paths.repository })
    const host = currentTransportHost()
    const { transport, selection, initialStatus } = await selectAtomicTransport({
      requested: input.transport ?? "cli",
      binding,
      version,
      repository: paths.repository,
      host,
    })
    const chosen = selection()
    if (chosen.reason !== undefined)
      console.error(`[atomic-broker] transport ${chosen.requested} unavailable, using cli: ${chosen.reason}`)
    const client = createAtomicClient({ ...binding, transport, version })
    const gate = createCheckoutGate()
    const scope = createScopeCache(client)
    if (initialStatus !== undefined) scope.seed(paths.repository, initialStatus)
    const context = createContextCache(client),
      probe = createProbeCache({
        transport,
        executable,
        environment,
        spawn: spawnAtomicProcess,
        repository: paths.repository,
        platform: process.platform,
        onMismatch: retire,
        initialVersion: version,
        peekStatus: scope.peek,
        onStatus: scope.seed,
      })
    const exec = createExecHandler({
      transport,
      resolveReactor: async () => {
        const current = selection()
        if (current.active === "reactor" && current.environment !== undefined) {
          return createReactorTransport(binding, current.environment)
        }
        const service = await locateReactorService({
          service: reactorEnvironment(binding.environment),
          pathValue: binding.environment["PATH"] ?? binding.environment["Path"],
          cwd: paths.repository,
          platform: host.platform,
          uid: host.uid,
        })
        return service.kind === "found" ? createReactorTransport(binding, service.environment) : undefined
      },
      gate,
      dropScope: scope.invalidate,
      dropContext: context.invalidate,
      dropProbe: probe.invalidate,
    })
    let route: ReturnType<typeof createRequestRouter> | undefined
    server = await listenBroker({
      socket: paths.socket,
      token: lease.token,
      ping: () => {
        if (closing || !serviceReady || startupFailed)
          throw new AtomicError("broker_unavailable", {
            operation: closing ? "retire" : "starting",
            sideEffectsPossible: false,
          })
        return {
          ...owner,
          broker: {
            protocol: { min: VERSION, max: VERSION },
            version: "1",
            repository: paths.repository,
            transport: selection(),
          },
        }
      },
      retire,
      async route(r, s) {
        if (closing) throw new AtomicError("broker_unavailable", { operation: "retire", sideEffectsPossible: false })
        if (!route) throw new AtomicError("broker_unavailable", { operation: "startup", sideEffectsPossible: false })
        if (
          (r.method === "atomic/exec" && r.params.command.mutation) ||
          r.method === "atomic/record" ||
          r.method === "atomic/record.settle"
        )
          await merge?.ready
        return route(r, s)
      },
    })
    setPrivateFileMode(paths.socket)
    owner = { ...owner, endpoint: endpointIdentity(paths.socket) }
    writeDaemonOwner(paths, owner)
    writePrivateFile(
      paths.identity,
      JSON.stringify({ repository: paths.repository, binaryPath: input.binaryPath, protocol: VERSION, version: "1" }),
    )
    const fence = () => {
      const saved = readDaemonOwner(paths)
      if (!saved || !sameOwner(saved, owner))
        throw new AtomicError("ownership_mismatch", { operation: "journal fence", sideEffectsPossible: false })
    }
    journal = await openJournal(paths.journal, owner, fence)
    recording = await createRecordingHost(
      paths,
      client,
      journal,
      gate,
      (checkout) => {
        scope.invalidate(checkout)
        context.invalidate()
      },
      environment,
    )
    merge = createMergeQueue({
      client,
      journal,
      guard: recording.guard,
      slot: recording.slot,
      gate,
      recovered: recording.ready,
      invalidate: () => {
        scope.invalidate()
        context.invalidate()
      },
    })
    const onRecoveryFailure = (label: string) => (error: unknown) => {
      startupFailed = true
      serviceReady = false
      process.emitWarning(`${label} recovery failed: ${String(error)}`)
      retire()
    }
    void recording.ready.catch(onRecoveryFailure("Recording"))
    void merge.ready.catch(onRecoveryFailure("Run queue"))
    route = createRequestRouter(paths, { scope, context, probe, exec, recording, merge })
    serviceReady = !startupFailed
    const self = await pingDaemon(paths, VERSION, lease.token)
    if (!self || self.nonce !== owner.nonce || !sameEndpoint(self.endpoint, owner.endpoint))
      throw new Error("Broker self-probe failed")
    process.once("SIGTERM", retire)
    process.once("SIGINT", retire)
    let idleAt = Date.now()
    timer = setInterval(() => {
      const a = server?.activity()
      if (!a || !journal || !recording) return
      const j = journal.counts()
      if (!mayExitIdle({ ...a, ...j, rechecking: recording.rechecking() || !!merge?.busy() })) idleAt = Date.now()
      else if (Date.now() - Math.max(idleAt, a.lastActive) >= 600000) retire()
    }, 30000)
    timer.unref()
    return { close, stopped: stopped }
  } catch (e) {
    closing = true
    clearInterval(timer)
    process.off("SIGTERM", retire)
    process.off("SIGINT", retire)
    const warnCleanup = (label: string) => (cleanupError: unknown) => {
      process.emitWarning(`Broker startup cleanup (${label}) failed: ${String(cleanupError)}`)
    }
    await server?.close().catch(warnCleanup("server"))
    await merge?.close().catch(warnCleanup("merge"))
    await recording?.close().catch(warnCleanup("recording"))
    removeDaemonMetadataForOwner(paths, owner)
    throw e
  } finally {
    lease.lock.release()
  }
}
