import { randomUUID } from "node:crypto"
import { open, rename, unlink } from "node:fs/promises"
import { dirname } from "node:path"
import { absent, type Line, type State, laneKey } from "./journal-replay"
export async function compactJournal(
  path: string,
  state: State,
  header: Extract<Line, { kind: "header" }>,
  fence: () => void,
) {
  fence()
  const at = Date.now(),
    v = 1
  const lines: Line[] = []
  for (const item of state.merges.values()) lines.push({ v, at, kind: "merge", item })
  for (const update of state.leadUpdates.values()) lines.push({ v, at, kind: "lead_update", update })
  for (const lane of state.lanes.values()) {
    if (lane.retired && ![...state.live.values()].some((w) => laneKey(w.session) === laneKey(lane.session))) continue
    lines.push({
      v,
      at,
      kind: "session",
      ...lane,
      seen: [...lane.seen],
      ackedVerbs: [...lane.ackedVerbs],
      failingVerbs: [...lane.failingVerbs],
      accepted: [...lane.accepted],
    })
  }
  for (const work of state.live.values()) {
    lines.push({ ...work, v, at, kind: "queued" })
    if (work.attempt) {
      lines.push({ v, at: work.at, kind: "in_flight", id: work.id, attempt: work.attempt, manual: work.manual })
      if (work.pid)
        lines.push({ v, at, kind: "spawned", id: work.id, pid: work.pid, startIdentity: work.startIdentity ?? null })
      if (work.state === "queued") lines.push({ v, at, kind: "requeued", id: work.id, reason: "restored" })
    }
    if (work.state === "parked")
      lines.push({ v, at, kind: "parked", id: work.id, error: "operation_indeterminate", manual: work.manual ?? false })
  }
  const temp = `${path}.${randomUUID()}.tmp`
  try {
    if (!lines.length) {
      await unlink(path).catch((e: unknown) => {
        if (!absent(e)) throw e
      })
    } else {
      {
        await using fd = await open(temp, "wx", 0o600)
        await fd.writeFile(
          [{ ...header, abandoned: state.abandoned }, ...lines].map((l) => JSON.stringify(l) + "\n").join(""),
        )
        await fd.sync()
      }
      fence()
      await rename(temp, path)
    }
    await using parent = await open(dirname(path), "r")
    await parent.sync()
    state.settledBytes = 0
  } finally {
    await unlink(temp).catch((e: unknown) => {
      if (!absent(e)) throw e
    })
  }
}
