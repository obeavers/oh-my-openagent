import { open } from "node:fs/promises"
import { getProcessStartIdentity } from "@oh-my-opencode/isolation-core/process-identity"
import { AtomicError, type RecordingTransitions, type DurableRecordingEntry } from "@oh-my-opencode/atomic-core"
import { unavailable } from "../protocol/wire-error"
import { applyLine, readJournal, type Line, laneKey } from "./journal-replay"
import { compactJournal } from "./journal-compaction"
type Action<L = Line> = L extends Line ? Omit<L, "v" | "at"> : never
async function persist(path: string, bytes: string) {
  await using fd = await open(path, "a", 0o600)
  const start = (await fd.stat()).size
  try {
    await fd.writeFile(bytes)
    await fd.sync()
  } catch (e) {
    await fd.truncate(start)
    await fd.sync()
    throw e
  }
}
export async function openJournal(
  path: string,
  owner: { nonce: string; pid: number; startedAt: string },
  fence: () => void,
  writeGroup = persist,
) {
  const state = await readJournal(path, true)
  let failed = false,
    refused = 0,
    seq = state.seq
  const header = { v: 1, at: Date.now(), kind: "header", ...owner, protocol: 1 } as const
  type Waiter = { line: Line; resolve: () => void; reject: (e: unknown) => void }
  const queue: Waiter[] = []
  let draining: Promise<void> | undefined
  async function drain() {
    while (queue.length) {
      const group = queue.splice(0)
      try {
        fence()
        await writeGroup(path, group.map((w) => JSON.stringify(w.line) + "\n").join(""))
        for (const w of group) {
          applyLine(state, w.line)
          w.resolve()
        }
        if (state.settledBytes > 8 * 1024 * 1024) await compactJournal(path, state, header, fence)
      } catch (e) {
        failed = true
        for (const w of [...group, ...queue.splice(0)]) w.reject(unavailable("journal", false, String(e)))
        return
      }
    }
  }
  function schedule() {
    if (!draining)
      draining = Promise.resolve()
        .then(drain)
        .finally(() => {
          draining = undefined
          if (queue.length) schedule()
        })
  }
  function append(action: Action) {
    if (failed || state.corrupt) return Promise.reject(unavailable("journal"))
    return new Promise<void>((resolve, reject) => {
      queue.push({ line: { ...action, v: 1, at: Date.now() }, resolve, reject })
      schedule()
    })
  }
  if (!state.corrupt) await append(header)
  const spawned = new Map<string, Promise<void>>()
  async function queued(entry: DurableRecordingEntry) {
    const size = Buffer.byteLength(JSON.stringify(entry))
    if (size > 1024 * 1024)
      throw new AtomicError("invalid_input", { operation: "record size", sideEffectsPossible: false })
    if (!state.lanes.has(laneKey(entry.session)))
      await append({
        kind: "session",
        session: entry.session,
        started: false,
        retired: false,
        correlation: "complete",
        seen: [],
        ackedVerbs: [],
        accepted: [],
      })
    await append({ ...entry, kind: "queued", id: entry.eventId, seq: ++seq })
  }
  const transitions: RecordingTransitions = {
    queued,
    inFlight: (id) => append({ kind: "in_flight", id, attempt: (state.live.get(id)?.attempt ?? 0) + 1 }),
    spawned(id, pid) {
      const saved = getProcessStartIdentity(pid).then((startIdentity) =>
        append({ kind: "spawned", id, pid, startIdentity }),
      )
      spawned.set(id, saved)
      void saved.catch(() => {
        failed = true
      })
    },
    async acknowledged(id) {
      await spawned.get(id)
      spawned.delete(id)
      await append({ kind: "acknowledged", id, via: "dispatch" })
    },
    async requeued(id) {
      await spawned.get(id)
      spawned.delete(id)
      await append({ kind: "requeued", id, reason: "known_not_started" })
    },
    async uncertain(id, error) {
      await spawned.get(id)
      spawned.delete(id)
      await append({ kind: "in_flight", id, attempt: state.live.get(id)?.attempt ?? 1, error, manual: true })
    },
  }
  return {
    state,
    transitions,
    append,
    fence,
    async waitSpawned(id: string) {
      await spawned.get(id)
      spawned.delete(id)
    },
    refuse() {
      refused++
    },
    status: () =>
      state.corrupt ? ("journal_corrupt" as const) : failed ? ("journal_unavailable" as const) : ("ok" as const),
    counts() {
      const all = [...state.live.values()]
      return {
        queued: all.filter((w) => w.state === "queued").length,
        inFlight: all.filter((w) => w.state === "in_flight" || w.manual).length,
        parked: all.filter((w) => w.state === "parked" && !w.manual).length,
        abandoned: state.abandoned,
        refused,
      }
    },
    async compact() {
      await draining
      if (!failed && !state.corrupt) await compactJournal(path, state, header, fence)
    },
  }
}
export type Journal = Awaited<ReturnType<typeof openJournal>>
