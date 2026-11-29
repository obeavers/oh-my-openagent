import { join } from "node:path"
import { AtomicError, type AtomicRecordingLock } from "@oh-my-opencode/atomic-core"
import {
  buildLockRecord,
  forgetLockRecord,
  markLockRecordReleased,
} from "@oh-my-opencode/team-core/team-state-store/lock-record"
import { publishLockRecord } from "@oh-my-opencode/team-core/team-state-store/lock-publish"
import { removeLockRecordIfUnchanged } from "@oh-my-opencode/team-core/team-state-store/lock-reclaim"
import { reapStaleLock } from "@oh-my-opencode/team-core/team-state-store/locks"
import { log } from "../../shared/logger"

const STALE_LOCK_MS = 300_000

export const acquireOpenCodeAtomicRecordingLock: AtomicRecordingLock = async ({ checkout, signal }) => {
  const path = join(checkout, ".atomic", "omo-recording.lock")
  signal.throwIfAborted()
  const record = await buildLockRecord("omo-atomic")
  if (!(await publishLockRecord(path, record))) {
    await reapStaleLock(path, STALE_LOCK_MS)
    throw new AtomicError("lock_timeout", { operation: "recording lock", sideEffectsPossible: false })
  }
  return () => {
    markLockRecordReleased(record)
    void removeLockRecordIfUnchanged(path, record, STALE_LOCK_MS)
      .then((result) => {
        if (result === "removed" || result === "absent" || result === "changed") forgetLockRecord(record)
      })
      .catch((error: unknown) =>
        log("[atomic] recording lock release failed", {
          error: error instanceof Error ? error.name : "unknown",
        }),
      )
  }
}
