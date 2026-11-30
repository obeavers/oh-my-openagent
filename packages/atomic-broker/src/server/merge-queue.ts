import {
  AtomicError,
  integrateRunChild,
  readOwnedRun,
  RunMergeConflict,
  updateRunLead,
  type AtomicClient,
  type createAtomicRecordingGuard,
} from "@oh-my-opencode/atomic-core"
import { remediationBrief, type MergeItem } from "../protocol/merge-state"
import type { Journal } from "./journal"
import type { createCheckoutGate } from "./checkout-gate"
import { unavailable } from "../protocol/wire-error"
type Gate = ReturnType<typeof createCheckoutGate>
export function createMergeQueue(host: {
  client: AtomicClient
  journal: Journal
  guard: Awaited<ReturnType<typeof createAtomicRecordingGuard>>
  gate: Gate
  slot: Gate
  recovered: Promise<unknown>
  invalidate: () => void
}) {
  const { journal, guard, client } = host,
    { store } = guard,
    { repository } = store.roots,
    { merges, leadUpdates } = journal.state
  const save = (item: MergeItem) => journal.append({ kind: "merge", item })
  let admissions: Promise<unknown> = Promise.resolve(),
    worker: Promise<void> | undefined,
    closing = false,
    recoveryBlocked = false
  const invalid = (message: string) =>
    new AtomicError("invalid_input", { operation: "merge queue", sideEffectsPossible: false, message })
  async function locked<T>(checkout: string, work: () => Promise<T>) {
    const done = await host.slot(repository, 30000)
    try {
      const unlock = await guard.acquire({ timeoutMs: 5000 })
      try {
        const leave = await host.gate(checkout, 5000)
        try {
          return await work()
        } finally {
          leave()
        }
      } finally {
        unlock()
      }
    } finally {
      done()
    }
  }
  async function integrate(item: MergeItem) {
    const before = await store.load(item.workspace)
    if (!before.run_id || before.run_id !== item.runId || before.stopped_source?.state !== item.generation)
      throw invalid("Receipt no longer identifies the queued child.")
    const target = await readOwnedRun(client, store, item.runId)
    if (target.run.owner !== item.owner) throw invalid("Run owner changed.")
    await locked(target.cwd, async () => {
      journal.fence()
      const child = await store.load(item.workspace)
      if (child.phase === "integrated" && child.integrated_generation === item.generation) return
      await guard.verifyNoInterruptedInsert(item.phase === "integrating" ? item.workspace : undefined)
      if (item.phase !== "integrating") await save({ ...item, phase: "integrating" })
      await integrateRunChild(client, store, child, true)
      host.invalidate()
    })
    await save({ ...item, phase: "integrated" })
  }
  async function finalize(runId: string) {
    const existing = leadUpdates.get(runId)
    if (existing?.phase === "updated" || existing?.phase === "blocked") return
    const latest = new Map([...merges.values()].filter((i) => i.runId === runId).map((i) => [i.logicalChild, i]))
    if (!latest.size || [...latest.values()].some((i) => i.phase !== "integrated")) return
    await locked(repository, async () => {
      const target = await readOwnedRun(client, store, runId)
      if (target.run.expectedChildren !== latest.size) return
      await guard.verifyNoInterruptedInsert()
      if (!existing) await journal.append({ kind: "lead_update", update: { runId, phase: "updating" } })
      try {
        await updateRunLead(client, store, runId)
      } catch (e) {
        if (e instanceof AtomicError && e.code === "lock_timeout") return
        await journal.append({
          kind: "lead_update",
          update: { runId, phase: "blocked", message: e instanceof Error ? e.message : String(e) },
        })
        return
      }
      await journal.append({ kind: "lead_update", update: { runId, phase: "updated" } })
      host.invalidate()
    })
  }
  async function drain() {
    if (journal.status() !== "ok") throw unavailable("merge queue")
    for (;;) {
      const item = [...merges.values()].find((i) => i.phase === "queued" || i.phase === "integrating")
      if (!item) break
      try {
        await integrate(item)
      } catch (e) {
        if (journal.status() !== "ok") throw e
        if (e instanceof AtomicError && e.code === "lock_timeout") throw e
        const detail = e instanceof RunMergeConflict ? e : undefined
        const predecessor =
          detail &&
          [...merges.values()]
            .reverse()
            .find((p) => p.runId === item.runId && p.phase === "integrated" && p.files.includes(detail.file))
        await save({
          ...item,
          phase: detail ? "remediation" : "abandoned",
          issue: {
            kind: detail?.kind ?? "indeterminate",
            file: detail?.file,
            checkout: detail?.checkout,
            predecessor: predecessor?.workspace,
            predecessorHashes: predecessor?.hashes ?? [],
            hashes: item.hashes,
            message: e instanceof Error ? e.message : String(e),
          },
        })
      }
    }
    for (const runId of new Set([...merges.values()].map((i) => i.runId))) await finalize(runId)
  }
  function wake(): Promise<void> {
    return (worker ??= drain().finally(() => {
      worker = undefined
    }))
  }
  const ready = host.recovered.then(
    () => (journal.status() === "ok" ? wake() : undefined),
    () => {
      recoveryBlocked = true
    },
  )
  async function admit(id: string) {
    if (closing || recoveryBlocked || journal.status() !== "ok") throw unavailable("merge queue")
    if (merges.has(id)) return
    const child = await store.load(id),
      source = child.stopped_source,
      receipt = child.lifecycle_receipt
    if (!source || !receipt || !child.run_id || !child.lifecycle_ended || child.phase !== "stopped")
      throw invalid("A settled run child receipt is required.")
    const { run } = await readOwnedRun(client, store, child.run_id)
    if (child.target_view !== "omo-run-" + run.id || child.work_item !== run.intent || leadUpdates.has(run.id))
      throw invalid("Run is finalized or receipt belongs to another run.")
    const original = child.remediates ? merges.get(child.remediates) : undefined
    if (
      child.remediates &&
      (!original ||
        original.runId !== run.id ||
        original.phase !== "remediation" ||
        child.base_state !== run.state ||
        [...merges.values()].some((i) => i.logicalChild === original.logicalChild && i.attempt > original.attempt))
    )
      throw invalid("Replacement must address the current remediation request from the updated run.")
    await save({
      runId: run.id,
      intent: run.intent,
      owner: run.owner,
      logicalChild: original?.logicalChild ?? id,
      attempt: original ? original.attempt + 1 : 0,
      workspace: id,
      generation: source.state,
      hashes: receipt.change_hashes,
      files: source.files.map(([p]) => p),
      phase: "queued",
    })
  }
  return {
    ready,
    inspect: (workspace: string) => {
      const item = merges.get(workspace)
      return item ? { item, brief: remediationBrief(item), lead: leadUpdates.get(item.runId) } : null
    },
    busy: () => !!worker,
    async enqueue(id: string) {
      const accepted = admissions.then(() => admit(id))
      admissions = accepted.catch(() => {})
      await accepted
      await ready
      do {
        await wake()
      } while (merges.get(id)?.phase === "queued")
      const item = merges.get(id)
      if (item?.phase !== "integrated")
        throw new AtomicError(item?.phase === "remediation" ? "promotion_conflict" : "operation_indeterminate", {
          operation: "merge queue",
          sideEffectsPossible: item?.phase === "abandoned",
          diagnostic: JSON.stringify(item && (remediationBrief(item) ?? item)),
          message: item?.phase === "remediation" ? JSON.stringify(remediationBrief(item)) : item?.issue?.message,
        })
      return store.load(id)
    },
    async close() {
      closing = true
      await admissions
      await worker
    },
  }
}
