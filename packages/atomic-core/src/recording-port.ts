import type {
  AtomicRecordingSession,
  AtomicRecordingEvent,
  AtomicRecordingAdmission,
  AtomicRecordingCorrelation,
  RecordingSessionState,
} from "./recording-session"
import type { AtomicErrorCode } from "./errors"
export type AtomicRecordingReceipt = {
  readonly pending: number
  readonly blocked: boolean
  readonly started: boolean
  readonly ended: boolean
  readonly turnOpen: boolean
  readonly correlation: AtomicRecordingCorrelation
  readonly ackedVerbs: readonly string[]
  readonly lastStoppedTurnId?: string
  readonly failure?: AtomicErrorCode
}
export type RecordingKey = Pick<AtomicRecordingSession, "sessionId" | "generation">
export type AtomicRecordingPort = {
  settleParent?(scope: { cwd: string; sessionId: string; untracked: readonly string[] }): Promise<boolean>
  record(
    session: AtomicRecordingSession,
    event: AtomicRecordingEvent,
    eventId?: string,
  ): Promise<AtomicRecordingAdmission>
  flush(key: RecordingKey, options: { timeoutMs: number; signal?: AbortSignal }): Promise<AtomicRecordingReceipt>
  close(options: { timeoutMs: number }): Promise<void>
}
/** True once everything the session admitted so far was recorded, with no failure and no blocked lane. */
export async function atomicRecordingSettled(
  port: Pick<AtomicRecordingPort, "flush">,
  key: RecordingKey,
  timeoutMs: number,
): Promise<boolean> {
  const receipt = await port.flush(key, { timeoutMs })
  return receipt.started && !receipt.blocked && !receipt.pending && !receipt.failure
}
export type DurableRecordingEntry = {
  readonly eventId: string
  readonly session: AtomicRecordingSession
  readonly event: AtomicRecordingEvent
  readonly admission: AtomicRecordingAdmission
}
export type RecordingSnapshot = Omit<RecordingSessionState, "seen"> & {
  seen: readonly string[]
  ackedVerbs: readonly string[]
  lastStoppedTurnId?: string
}
export type RecordingTransitions = {
  queued(entry: DurableRecordingEntry): Promise<void>
  inFlight(eventId: string): Promise<void>
  spawned(eventId: string, pid: number): void
  acknowledged(eventId: string): Promise<void>
  requeued(eventId: string): Promise<void>
  uncertain(eventId: string, code: AtomicErrorCode): Promise<void>
}
