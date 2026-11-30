import { open } from "node:fs/promises"
import { getProcessStartIdentity } from "@oh-my-opencode/isolation-core/process-identity"
import { AtomicError, type RecordingTransitions, type DurableRecordingEntry } from "@oh-my-opencode/atomic-core"
import { unavailable } from "../protocol/wire-error"
import { applyLine, readJournal, type Line, type Live, laneKey } from "./journal-replay"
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
function simulateTransition(
  liveStates: Map<string, Live["state"]>,
  liveAttempts: Map<string, number>,
  line: Line,
): string | null {
  switch (line.kind) {
    case "merge":
    case "lead_update":
    case "header":
    case "session":
      return null
    case "queued":
      liveStates.set(line.id, "queued")
      liveAttempts.set(line.id, 0)
      return null
    case "in_flight":
      if (!liveStates.has(line.id)) return `journal transition without an entry: ${line.kind}`
      liveStates.set(line.id, "in_flight")
      liveAttempts.set(line.id, line.attempt)
      return null
    case "spawned":
      if (!liveStates.has(line.id)) return `journal transition without an entry: ${line.kind}`
      if (!Number.isFinite(line.pid) || line.pid <= 0) return `journal spawned transition has invalid pid: ${line.pid}`
      return null
    case "requeued":
      if (!liveStates.has(line.id)) return `journal transition without an entry: ${line.kind}`
      liveStates.set(line.id, "queued")
      return null
    case "parked":
      if (!liveStates.has(line.id)) return `journal transition without an entry: ${line.kind}`
      liveStates.set(line.id, "parked")
      return null
    case "acknowledged":
    case "abandoned":
      if (!liveStates.has(line.id)) return `journal transition without an entry: ${line.kind}`
      liveStates.delete(line.id)
      liveAttempts.delete(line.id)
      return null
  }
}
export async function openJournal(
  path: string,
  owner: { nonce: string; pid: number; startedAt: string },
  fence: () => void,
  writeGroup = persist,
  readStartIdentity: (pid: number) => Promise<string | null> = getProcessStartIdentity,
) {
  const state = await readJournal(path, true)
  let failed = false,
    refused = 0,
    seq = state.seq
  const header = { v: 1, at: Date.now(), kind: "header", ...owner, protocol: 1 } as const
  type Waiter = {
    line: Line
    resolve: () => void
    reject: (e: unknown) => void
    skipIfNotInFlight?: { readonly attempt?: number }
  }
  const queue: Waiter[] = []
  let draining: Promise<void> | undefined
  async function drain() {
    while (queue.length) {
      const group = queue.splice(0)
      const simStates = new Map<string, Live["state"]>([...state.live].map(([id, work]) => [id, work.state]))
      const simAttempts = new Map<string, number>([...state.live].map(([id, work]) => [id, work.attempt]))
      const valid: Waiter[] = []
      for (const w of group) {
        if (w.skipIfNotInFlight && w.line.kind === "spawned") {
          const liveState = simStates.get(w.line.id)
          const liveAttempt = simAttempts.get(w.line.id)
          if (
            liveState !== "in_flight" ||
            (w.skipIfNotInFlight.attempt !== undefined && liveAttempt !== w.skipIfNotInFlight.attempt)
          ) {
            w.resolve()
            continue
          }
        }
        const invalidReason = simulateTransition(simStates, simAttempts, w.line)
        if (invalidReason !== null) {
          w.reject(
            new AtomicError("invalid_input", {
              operation: "journal transition",
              sideEffectsPossible: false,
              message: invalidReason,
            }),
          )
          continue
        }
        valid.push(w)
      }
      if (!valid.length) continue
      try {
        fence()
        await writeGroup(path, valid.map((w) => JSON.stringify(w.line) + "\n").join(""))
        for (const w of valid) {
          applyLine(state, w.line)
          w.resolve()
        }
        if (state.settledBytes > 8 * 1024 * 1024) await compactJournal(path, state, header, fence)
      } catch (e) {
        failed = true
        for (const w of [...valid, ...queue.splice(0)]) w.reject(unavailable("journal", false, String(e)))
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
  function enqueue(action: Action, skipIfNotInFlight?: { readonly attempt?: number }) {
    if (failed || state.corrupt) return Promise.reject(unavailable("journal"))
    return new Promise<void>((resolve, reject) => {
      queue.push({ line: { ...action, v: 1, at: Date.now() }, resolve, reject, skipIfNotInFlight })
      schedule()
    })
  }
  function append(action: Action) {
    return enqueue(action)
  }
  if (!state.corrupt) await append(header)
  const spawned = new Map<string, Set<Promise<void>>>()
  const allSpawned = new Set<Promise<void>>()
  async function waitSpawned(id: string) {
    for (;;) {
      const pending = spawned.get(id)
      if (!pending || pending.size === 0) return
      await Promise.allSettled([...pending])
    }
  }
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
      const expectedAttempt = state.live.get(id)?.attempt
      const saved = (async () => {
        let startIdentity: string | null = null
        try {
          startIdentity = await readStartIdentity(pid)
        } catch (error) {
          if (!(error instanceof Error)) throw error
          startIdentity = null
        }
        if (failed || state.corrupt) return
        const current = state.live.get(id)
        if (current?.state !== "in_flight" || (expectedAttempt !== undefined && current.attempt !== expectedAttempt)) {
          return
        }
        await enqueue({ kind: "spawned", id, pid, startIdentity }, { attempt: expectedAttempt })
      })()
      const tracked = saved.finally(() => {
        allSpawned.delete(tracked)
        const set = spawned.get(id)
        set?.delete(tracked)
        if (set?.size === 0) spawned.delete(id)
      })
      const set = spawned.get(id) ?? new Set()
      set.add(tracked)
      spawned.set(id, set)
      allSpawned.add(tracked)
      void tracked.catch((error: unknown) => {
        if (error instanceof AtomicError && error.code === "broker_unavailable") failed = true
      })
    },
    async acknowledged(id) {
      await waitSpawned(id)
      await append({ kind: "acknowledged", id, via: "dispatch" })
    },
    async requeued(id) {
      await waitSpawned(id)
      await append({ kind: "requeued", id, reason: "known_not_started" })
    },
    async uncertain(id, error) {
      await waitSpawned(id)
      await append({ kind: "in_flight", id, attempt: state.live.get(id)?.attempt ?? 1, error, manual: true })
    },
  }
  return {
    state,
    transitions,
    append,
    fence,
    waitSpawned,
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
      while (allSpawned.size > 0 || draining) {
        if (allSpawned.size > 0) await Promise.allSettled([...allSpawned])
        if (draining) await draining
      }
      if (!failed && !state.corrupt) await compactJournal(path, state, header, fence)
    },
  }
}
export type Journal = Awaited<ReturnType<typeof openJournal>>
