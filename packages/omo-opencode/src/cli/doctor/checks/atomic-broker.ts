import {
  brokerPaths,
  inspectAtomicBroker,
  inspectAtomicTransport,
  type AtomicTransportSelection,
} from "@oh-my-opencode/atomic-broker"
import { atomicEnvironment, locateAtomicRepository } from "@oh-my-opencode/atomic-core"
import { resolveOmoProfileName, type OmoAtomicSettings } from "@oh-my-opencode/omo-config-core"

const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`

function transportLine(
  requested: AtomicTransportSelection["requested"],
  selection: AtomicTransportSelection | undefined,
  running: boolean,
): string {
  if (selection === undefined) return "Atomic transport: cli (the running broker predates transport selection)"
  if (selection.requested !== requested)
    return `Atomic transport: ${selection.active} (the running broker was started with ${selection.requested}; ${requested} applies on the next connection)`
  if (requested === "cli") return "Atomic transport: cli"
  if (requested === "auto") {
    if (selection.active === "cli") {
      return selection.reason !== undefined
        ? `Atomic transport: cli (auto; ${selection.reason})`
        : "Atomic transport: cli (auto; libatomic unavailable)"
    }
    return running
      ? `Atomic transport: ${selection.active} (auto; ${selection.detail})`
      : `Atomic transport: ${selection.active} (auto) once a broker starts and verifies it against the CLI (${selection.detail})`
  }
  if (selection.active !== requested)
    return `Atomic transport: ${selection.active} (requested ${requested}; ${selection.reason})`
  return running
    ? `Atomic transport: ${selection.active} (${selection.detail})`
    : `Atomic transport: ${selection.active} once a broker starts and verifies it against the CLI (${selection.detail})`
}

export async function atomicBrokerDetails(
  cwd: string,
  settings: Pick<OmoAtomicSettings, "binary_path" | "broker"> & {
    readonly isolation?: Pick<OmoAtomicSettings["isolation"], "sandbox_root">
  },
  inspect = inspectAtomicBroker,
  inspectTransport = inspectAtomicTransport,
  platform: NodeJS.Platform = process.platform,
) {
  const requested = settings.broker.transport
  const direct = (why: string) => ({
    healthy: true,
    transportFallbackWarning:
      requested !== "cli" && requested !== "auto"
        ? `Explicitly requested Atomic transport "${requested}" fell back to "cli" (broker is not in use: ${why}).`
        : undefined,
    details: [
      `Atomic backend: direct (${why})`,
      requested === "cli" || requested === "auto"
        ? `Atomic transport: cli (${requested === "auto" ? "auto; direct backend" : "explicit"})`
        : `Atomic transport: cli (requested ${requested}; it applies to the broker, which is not in use)`,
    ],
  })
  if (platform === "win32") return direct("Windows")
  const location = await locateAtomicRepository(cwd)
  if (!location) return direct("no repository")
  const environment = atomicEnvironment(process.env)
  if (process.env.OMO_ATOMIC_BROKER_DIR) environment.OMO_ATOMIC_BROKER_DIR = process.env.OMO_ATOMIC_BROKER_DIR
  const binaryPath = settings.binary_path
  const profile = resolveOmoProfileName()
  const result = await inspect(
    await brokerPaths({
      repository: location.repository,
      binaryPath,
      environment,
      sandboxRoot: settings.isolation?.sandbox_root,
      profile,
    }),
  )
  const counts = result.running ? result.health.journal : result
  const selection = result.running
    ? result.transport
    : await inspectTransport({
        requested,
        repository: location.repository,
        binaryPath,
        environment: atomicEnvironment(process.env),
      })
  const transportFallbackWarning =
    requested !== "cli" &&
    (requested as string) !== "auto" &&
    selection !== undefined &&
    selection.requested === requested &&
    selection.active !== requested
      ? `Explicitly requested Atomic transport "${requested}" fell back to "${selection.active}"${"reason" in selection && selection.reason ? ` (${selection.reason})` : ""}.`
      : undefined
  return {
    healthy: result.running
      ? result.health.healthy
      : !result.corrupt && !counts.queued && !counts.inFlight && !counts.parked && !counts.abandoned,
    transportFallbackWarning,
    details: [
      result.running
        ? `Atomic backend: broker (pid ${result.pid}, protocol ${result.protocol}, health ${result.health.healthy ? "healthy" : result.health.broker === "ok" ? "unhealthy" : result.health.broker})`
        : `Atomic backend: broker offline${result.corrupt ? " (journal corrupt)" : ""}`,
      transportLine(requested, selection, result.running),
      `Broker journal: queued=${counts.queued}, in_flight=${counts.inFlight}, parked=${counts.parked}, abandoned=${counts.abandoned}`,
      ...(result.queue.items.length
        ? [
            "Merge queue: " + result.queue.items.map((i) => i.workspace + "=" + i.phase).join(", "),
            ...result.queue.items
              .filter((i) => i.issue)
              .map(
                (i) =>
                  `Run ${i.runId}, lead ${i.owner}: ${i.issue?.kind} at ${i.issue?.file ?? "unknown path"}; predecessor ${i.issue?.predecessor ?? "unknown"}. ${i.issue?.message}`,
              ),
            ...result.queue.leadUpdates.map((u) => "Lead update: " + u.runId + "=" + u.phase),
          ]
        : []),
      ...result.retained.map(
        (work) =>
          `Inspect retained ${work.verb}: cd ${quote(work.cwd)} && atomic session show --json -- ${quote(work.session)}`,
      ),
    ],
  }
}
