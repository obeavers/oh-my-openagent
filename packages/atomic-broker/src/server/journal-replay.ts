import { MergeItem, LeadUpdate } from "../protocol/merge-state"
import { readFile, readdir, rename, truncate } from "node:fs/promises"
import { dirname, join } from "node:path"
import * as z from "zod"
import {
  admitRecordingEvent,
  ATOMIC_ERROR_CODES,
  type RecordingSessionState,
  type DurableRecordingEntry,
} from "@oh-my-opencode/atomic-core"
import { Admission, Correlation, Event, Session } from "../protocol/wire-schema"
const common = { v: z.literal(1), at: z.number() }
const id = z.string().min(1),
  entry = { eventId: id, session: Session, event: Event, admission: Admission }
const kind = <K extends string, S extends z.ZodRawShape>(k: K, shape: S) =>
  z.object({ ...common, kind: z.literal(k), ...shape })
export const JournalLine = z.discriminatedUnion("kind", [
  kind("merge", { item: MergeItem }),
  kind("lead_update", { update: LeadUpdate }),
  kind("header", { nonce: id, pid: z.number(), startedAt: id, protocol: z.number(), abandoned: z.number().optional() }),
  kind("session", {
    session: Session,
    started: z.boolean(),
    retired: z.boolean(),
    correlation: Correlation,
    seen: z.array(id),
    ackedVerbs: z.array(id),
    failingVerbs: z.array(id).optional(),
    lastStoppedTurnId: id.optional(),
    turnId: id.optional(),
    accepted: z.array(z.tuple([id, Admission])),
  }),
  kind("queued", { id, ...entry, seq: z.number() }),
  kind("in_flight", {
    id,
    attempt: z.number(),
    manual: z.boolean().optional(),
    error: z.enum(ATOMIC_ERROR_CODES).optional(),
  }),
  kind("spawned", { id, pid: z.number().positive(), startIdentity: id.nullable() }),
  kind("requeued", { id, reason: id }),
  kind("parked", { id, error: z.enum(ATOMIC_ERROR_CODES), manual: z.boolean() }),
  kind("abandoned", { id, reason: id }),
  kind("acknowledged", { id, via: z.enum(["dispatch", "reconciled"]) }),
])
export type Line = z.infer<typeof JournalLine>
export type Live = DurableRecordingEntry & {
  id: string
  seq: number
  at: number
  state: "queued" | "in_flight" | "parked"
  attempt: number
  eventBytes: number
  pid?: number
  startIdentity?: string | null
  manual?: boolean
}
export type LaneState = RecordingSessionState & {
  failingVerbs: Set<string>
  ackedVerbs: Set<string>
  lastStoppedTurnId?: string
  accepted: Map<string, z.infer<typeof Admission>>
}
export const laneKey = (s: { sessionId: string; generation: number }) => JSON.stringify([s.sessionId, s.generation])
function journalState() {
  return {
    merges: new Map<string, MergeItem>(),
    leadUpdates: new Map<string, LeadUpdate>(),
    lanes: new Map<string, LaneState>(),
    live: new Map<string, Live>(),
    sessionBacklog: new Map<string, { count: number; bytes: number }>(),
    abandoned: 0,
    seq: 0,
    settledBytes: 0,
    corrupt: false,
  }
}
export type State = ReturnType<typeof journalState>
export function applyLine(state: State, line: Line) {
  switch (line.kind) {
    case "merge":
      if (
        state.merges.has(line.item.workspace) ||
        line.item.phase === "integrated" ||
        line.item.phase === "abandoned"
      ) {
        state.settledBytes += Buffer.byteLength(JSON.stringify(line))
      }
      state.merges.set(line.item.workspace, line.item)
      return
    case "lead_update":
      if (
        state.leadUpdates.has(line.update.runId) ||
        line.update.phase === "updated" ||
        line.update.phase === "blocked"
      ) {
        state.settledBytes += Buffer.byteLength(JSON.stringify(line))
      }
      state.leadUpdates.set(line.update.runId, line.update)
      return
    case "header":
      if (line.abandoned !== undefined) state.abandoned = line.abandoned
      return
    case "session":
      state.lanes.set(laneKey(line.session), {
        ...line,
        seen: new Set(line.seen),
        ackedVerbs: new Set(line.ackedVerbs),
        failingVerbs: new Set(line.failingVerbs),
        accepted: new Map(line.accepted),
      })
      return
    case "queued": {
      let lane = state.lanes.get(laneKey(line.session))
      if (!lane) {
        lane = {
          session: line.session,
          started: false,
          retired: false,
          correlation: "complete",
          seen: new Set(),
          ackedVerbs: new Set(),
          failingVerbs: new Set(),
          accepted: new Map(),
        }
        state.lanes.set(laneKey(line.session), lane)
      }
      if (!lane.accepted.has(line.eventId)) {
        const result = admitRecordingEvent(lane, line.event)
        if (result === "incomplete" && lane.correlation === "complete") lane.correlation = result
        lane.accepted.set(line.eventId, line.admission)
      }
      const previous = state.live.get(line.id)
      const eventBytes = Buffer.byteLength(JSON.stringify(line.event))
      if (previous) adjustBacklog(state, previous.session.sessionId, -1, -previous.eventBytes)
      state.live.set(line.id, { ...line, state: "queued", attempt: 0, eventBytes })
      adjustBacklog(state, line.session.sessionId, 1, eventBytes)
      state.seq = Math.max(state.seq, line.seq)
      return
    }
  }
  const work = state.live.get(line.id)
  if (!work) throw new Error(`journal transition without an entry: ${line.kind}`)
  const lane = state.lanes.get(laneKey(work.session))
  switch (line.kind) {
    case "in_flight":
      work.at = line.at
      work.state = "in_flight"
      work.manual = line.manual
      if (line.manual) lane?.failingVerbs.add(work.event.verb)
      work.attempt = line.attempt
      if (!line.manual) {
        delete work.pid
        delete work.startIdentity
      }
      break
    case "spawned":
      work.pid = line.pid
      work.startIdentity = line.startIdentity
      break
    case "requeued":
      work.state = "queued"
      state.settledBytes += Buffer.byteLength(JSON.stringify(line))
      break
    case "parked":
      work.state = "parked"
      work.manual = line.manual
      state.settledBytes += Buffer.byteLength(JSON.stringify(line))
      break
    case "acknowledged":
      lane?.failingVerbs.delete(work.event.verb)
      lane?.ackedVerbs.add(work.event.verb)
      if (lane && work.event.verb === "stop") lane.lastStoppedTurnId = work.event.turnId
      state.live.delete(line.id)
      adjustBacklog(state, work.session.sessionId, -1, -work.eventBytes)
      state.settledBytes += Buffer.byteLength(JSON.stringify(work))
      break
    case "abandoned":
      if (lane) {
        lane.correlation = "degraded"
        lane.failingVerbs.add(work.event.verb)
      }
      state.abandoned++
      state.live.delete(line.id)
      adjustBacklog(state, work.session.sessionId, -1, -work.eventBytes)
      state.settledBytes += Buffer.byteLength(JSON.stringify(work))
      break
  }
}
function adjustBacklog(state: State, sessionId: string, deltaCount: number, deltaBytes: number) {
  const current = state.sessionBacklog.get(sessionId) ?? { count: 0, bytes: 0 }
  const count = Math.max(0, current.count + deltaCount)
  const bytes = Math.max(0, current.bytes + deltaBytes)
  if (count === 0) state.sessionBacklog.delete(sessionId)
  else state.sessionBacklog.set(sessionId, { count, bytes })
}
export const CORRUPT_JOURNAL_PATTERN = /^journal\.corrupt-/
export const absent = (e: unknown) => e instanceof Error && "code" in e && e.code === "ENOENT"
export async function readJournal(path: string, repair = false) {
  const state = journalState()
  const files = await readdir(dirname(path)).catch((e: unknown) => {
    if (absent(e)) return []
    throw e
  })
  if (files.some((f) => CORRUPT_JOURNAL_PATTERN.test(f))) {
    state.corrupt = true
    return state
  }
  const bytes = await readFile(path).catch((e: unknown) => {
    if (absent(e)) return Buffer.alloc(0)
    throw e
  })
  const bound = bytes.lastIndexOf(10) + 1
  try {
    for (const raw of bytes.subarray(0, bound).toString().split("\n")) {
      if (raw) applyLine(state, JournalLine.parse(JSON.parse(raw)))
    }
  } catch {
    if (repair) await rename(path, join(dirname(path), `journal.corrupt-${Date.now()}.ndjson`))
    state.corrupt = true
    return state
  }
  if (repair && bound < bytes.length) await truncate(path, bound)
  return state
}
