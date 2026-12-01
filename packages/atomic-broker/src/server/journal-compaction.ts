import { randomUUID } from "node:crypto"
import { mkdir, open, readdir, rename, unlink } from "node:fs/promises"
import { dirname, join } from "node:path"
import { absent, CORRUPT_JOURNAL_PATTERN, type Line, type State, laneKey } from "./journal-replay"

async function quarantineCorruptJournals(dir: string) {
  const files = await readdir(dir).catch((e: unknown) => {
    if (absent(e)) return []
    throw e
  })
  const corrupt = files.filter((file) => CORRUPT_JOURNAL_PATTERN.test(file))
  if (corrupt.length === 0) return
  const quarantineDir = join(dir, "quarantine")
  await mkdir(quarantineDir, { recursive: true, mode: 0o700 })
  for (const file of corrupt) {
    await rename(join(dir, file), join(quarantineDir, file)).catch((e: unknown) => {
      if (!absent(e)) throw e
    })
  }
  if (process.platform !== "win32") {
    await using handle = await open(quarantineDir, "r")
    await handle.sync()
  }
}
const MAX_TERMINAL_LEAD_UPDATES = 256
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
  const liveLaneKeys = new Set([...state.live.values()].map((w) => laneKey(w.session)))
  const prunedMerges: string[] = []
  const prunedLanes: string[] = []
  const prunedLeadUpdates: string[] = []
  const terminalLeadRunIds = [...state.leadUpdates.values()]
    .filter((u) => u.phase === "updated" || u.phase === "blocked")
    .map((u) => u.runId)
  const droppedLeadRuns = new Set(
    terminalLeadRunIds.length > MAX_TERMINAL_LEAD_UPDATES
      ? terminalLeadRunIds.slice(0, terminalLeadRunIds.length - MAX_TERMINAL_LEAD_UPDATES)
      : [],
  )
  for (const [workspace, item] of state.merges) {
    const leadPhase = state.leadUpdates.get(item.runId)?.phase
    const runFinalized = leadPhase === "updated" || leadPhase === "blocked"
    if (runFinalized && (item.phase === "integrated" || item.phase === "abandoned")) {
      prunedMerges.push(workspace)
      continue
    }
    lines.push({ v, at, kind: "merge", item })
  }
  for (const [runId, update] of state.leadUpdates) {
    if (droppedLeadRuns.has(runId)) {
      prunedLeadUpdates.push(runId)
      continue
    }
    lines.push({ v, at, kind: "lead_update", update })
  }
  for (const [key, lane] of state.lanes) {
    if (lane.retired && !liveLaneKeys.has(key)) {
      prunedLanes.push(key)
      continue
    }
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
    await quarantineCorruptJournals(dirname(path))
    if (process.platform !== "win32") {
      await using parent = await open(dirname(path), "r")
      await parent.sync()
    }
    for (const workspace of prunedMerges) state.merges.delete(workspace)
    for (const runId of prunedLeadUpdates) state.leadUpdates.delete(runId)
    for (const key of prunedLanes) state.lanes.delete(key)
    state.settledBytes = 0
    state.corrupt = false
  } finally {
    await unlink(temp).catch((e: unknown) => {
      if (!absent(e)) throw e
    })
  }
}
