import { brokerPaths, inspectAtomicBroker } from "@oh-my-opencode/atomic-broker"
import { atomicEnvironment, locateAtomicRepository } from "@oh-my-opencode/atomic-core"

const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`

export async function atomicBrokerDetails(cwd: string, binaryPath?: string, inspect = inspectAtomicBroker) {
  if (process.platform === "win32") return { healthy: true, details: ["Atomic backend: direct (Windows)"] }
  const location = await locateAtomicRepository(cwd)
  if (!location) return { healthy: true, details: ["Atomic backend: direct (no repository)"] }
  const environment = atomicEnvironment(process.env)
  if (process.env.OMO_ATOMIC_BROKER_DIR) environment.OMO_ATOMIC_BROKER_DIR = process.env.OMO_ATOMIC_BROKER_DIR
  const result = await inspect(await brokerPaths({ repository: location.repository, binaryPath, environment }))
  const counts = result.running ? result.health.journal : result
  return {
    healthy: result.running
      ? result.health.healthy
      : !result.corrupt && !counts.queued && !counts.inFlight && !counts.parked,
    details: [
      result.running
        ? `Atomic backend: broker (pid ${result.pid}, protocol ${result.protocol}, health ${result.health.healthy ? "healthy" : result.health.broker === "ok" ? "unhealthy" : result.health.broker})`
        : `Atomic backend: broker offline${result.corrupt ? " (journal corrupt)" : ""}`,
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
