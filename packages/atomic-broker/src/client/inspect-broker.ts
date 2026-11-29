import { queueStatus } from "../protocol/merge-state"
import { readAuthToken, pingDaemon } from "@oh-my-opencode/daemon-core"
import { createBrokerConnection } from "./broker-connection"
import { readJournal } from "../server/journal-replay"
import type { BrokerPaths } from "../protocol/broker-paths"
import { Health, Ping, ATOMIC_BROKER_PROTOCOL_VERSION as VERSION } from "../protocol/wire-schema"
export async function inspectAtomicBroker(paths: BrokerPaths) {
  const token = readAuthToken(paths)
  const ping = token && (await pingDaemon(paths, VERSION, token))
  const state = await readJournal(paths.journal)
  const live = [...state.live.values()]
  const retained = live
    .filter((w) => w.manual || w.state === "parked")
    .map((w) => ({ cwd: w.session.cwd, session: w.session.sessionId, verb: w.event.verb }))
  if (ping) {
    const connection = createBrokerConnection(paths, async () => {})
    try {
      return {
        running: true as const,
        pid: ping.pid,
        protocol: VERSION,
        retained,
        queue: queueStatus(state),
        transport: Ping.parse(await connection.request("omo/ping", {})).broker.transport,
        health: Health.parse(await connection.request("atomic/health", {})),
      }
    } finally {
      connection.close()
    }
  }
  return {
    retained,
    queue: queueStatus(state),
    running: false as const,
    corrupt: state.corrupt,
    queued: live.filter((w) => w.state === "queued").length,
    inFlight: live.filter((w) => w.state === "in_flight" || w.manual).length,
    parked: live.filter((w) => w.state === "parked" && !w.manual).length,
    abandoned: state.abandoned,
    uncertain: live
      .filter((w) => w.manual)
      .map((w) => ({
        eventId: w.id,
        session: w.session.sessionId,
        verb: w.event.verb,
        resolution: "Inspect the session ledger before resolving the retained hook.",
      })),
  }
}
