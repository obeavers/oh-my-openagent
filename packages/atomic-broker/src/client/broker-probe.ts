import { readyProbeFromSnapshot, type AtomicProbe, type AtomicProbeBackend } from "@oh-my-opencode/atomic-core"
import { Probe, Scope } from "../protocol/wire-schema"
import { decodeError } from "../protocol/wire-error"
import type { BrokerConnection } from "./broker-connection"
export async function brokerProbe(
  connection: BrokerConnection,
  cwd: string,
  backend: AtomicProbeBackend,
  signal?: AbortSignal,
): Promise<AtomicProbe> {
  const result = Probe.parse(await connection.request("atomic/probe", { cwd }, { signal }))
  if (result.kind === "unavailable") return { kind: "unavailable", error: decodeError(result.error) }
  const scope = Scope.parse(await connection.request("atomic/scope", { cwd }, { signal }))
  return readyProbeFromSnapshot(result.snapshot, scope.view, backend)
}
