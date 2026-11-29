import type { AtomicClient } from "./client"
import type { AtomicCallOptions } from "./client-runner"
import type { AtomicOpDetail, AtomicOpEntry } from "./contracts"
import { AtomicError } from "./errors"
import type { AtomicOpLedger } from "./op-ledger"

const JOURNAL_WINDOW = 64

type OpSummary = Pick<AtomicOpEntry, "id" | "kind" | "timestamp_utc"> & { readonly actor: string }

export type AtomicOpRefusal = {
  readonly kind: "refused"
  readonly reason:
    | "no_session_op"
    | "not_owned"
    | "foreign_op_above"
    | "not_head"
    | "unsupported_kind"
    | "outside_journal_window"
    | "divergent_heads"
    | "dirty_working_copy"
    | "batch_modified"
  readonly message: string
  readonly target?: OpSummary
  readonly foreign?: OpSummary
  readonly paths?: readonly string[]
}

type GuardOptions = {
  readonly client: Pick<AtomicClient, "opLog" | "opShow" | "opUndo" | "opRestore" | "status" | "sessionShow">
  readonly sessionId: string
  readonly ledger: AtomicOpLedger
}

/** `sandbox` is true only for a managed sandbox this session owns; its working-copy journal is the session's. */
type GuardRequest = { readonly id: string | undefined; readonly sandbox: boolean }

function summarize({ id, kind, timestamp_utc, actor }: AtomicOpEntry): OpSummary {
  return { id, kind, timestamp_utc, actor: actor.name }
}

function refuse(reason: AtomicOpRefusal["reason"], message: string, detail: Partial<AtomicOpRefusal> = {}) {
  return { kind: "refused" as const, reason, message, ...detail }
}

export function createAtomicOpGuard({ client, sessionId, ledger }: GuardOptions) {
  async function admit(call: AtomicCallOptions, request: GuardRequest, verb: "undo" | "restore") {
    const log = await client.opLog({ ...call, limit: JOURNAL_WINDOW })
    const [head] = log.entries
    if (log.head_state.state !== "single" || head === undefined || head.id !== log.head_state.head) {
      return refuse("divergent_heads", "The operation journal has no single head; resolve it with Atomic first.")
    }
    const appended = new Set(await ledger.read())
    let recorded: Promise<ReadonlySet<string>> | undefined
    const verdicts = new Map<string, Promise<boolean>>()
    const sessionChanges = () =>
      (recorded ??= client.sessionShow({ ...call, sessionId }).then(
        ([, turns]) => new Set(turns.flatMap((turn) => turn.change_hashes)),
        (error: unknown) => {
          if (!(error instanceof AtomicError)) throw error
          return new Set<string>()
        },
      ))
    async function judge(entry: AtomicOpEntry) {
      if (entry.kind === "anchor") return false
      if (request.sandbox && entry.scope.kind === "working_copy" && entry.scope.id === log.scope.id) return true
      if (appended.has(entry.id)) return true
      if (entry.kind !== "record") return false
      const { evidence } = await client.opShow({ ...call, id: entry.id })
      const changes = await sessionChanges()
      return evidence.length > 0 && evidence.every((hash) => changes.has(hash))
    }
    function owned(entry: AtomicOpEntry) {
      let verdict = verdicts.get(entry.id)
      if (verdict === undefined) verdicts.set(entry.id, (verdict = judge(entry)))
      return verdict
    }

    let index = -1
    if (request.id === undefined) {
      for (const [position, entry] of log.entries.entries()) {
        if (await owned(entry)) {
          index = position
          break
        }
      }
      if (index === -1) {
        return refuse("no_session_op", "This session has no operation in the recent journal.", {
          foreign: summarize(head),
        })
      }
    } else {
      const resolved = (await client.opShow({ ...call, id: request.id })).id
      index = log.entries.findIndex((entry) => entry.id === resolved)
    }
    const target = log.entries[index]
    if (target === undefined) {
      return refuse("outside_journal_window", `Operation ${request.id} is older than the recent journal window.`)
    }
    if (!(await owned(target))) {
      return refuse("not_owned", `Operation ${target.id} does not belong to this session.`, {
        foreign: summarize(target),
      })
    }
    for (const above of log.entries.slice(0, index)) {
      if (await owned(above)) continue
      return refuse("foreign_op_above", `Operation ${above.id} from ${above.actor.name} sits above ${target.id}.`, {
        target: summarize(target),
        foreign: summarize(above),
      })
    }
    if (verb === "undo" && index !== 0) {
      return refuse("not_head", `Undo applies to the journal head ${head.id}; restore reaches older states.`, {
        target: summarize(target),
      })
    }
    if (verb === "undo" && target.kind !== "record") {
      return refuse("unsupported_kind", `Undo reverts a recorded change; use restore for a ${target.kind} operation.`, {
        target: summarize(target),
      })
    }
    const status = await client.status(call)
    const paths = status.entries.filter((entry) => entry.status !== "untracked").map((entry) => entry.path)
    if (paths.length > 0) {
      return refuse("dirty_working_copy", "Unrecorded changes to tracked files would be discarded.", {
        target: summarize(target),
        paths,
      })
    }
    return { kind: "admitted" as const, target, head }
  }

  /** `op restore` is the only verb that rewrites files, so both verbs end by projecting the tree through it. */
  async function project(call: AtomicCallOptions, onto: string, parent: string) {
    const restored: AtomicOpDetail = await client.opRestore({ ...call, id: onto })
    const after = await client.opLog({ ...call, limit: 4 })
    const materialized = after.entries.find(
      (entry) => entry.kind === "materialize" && entry.parents.includes(restored.id),
    )
    await ledger.append([restored.id, ...(materialized === undefined ? [] : [materialized.id])])
    if (!restored.parents.includes(parent)) {
      throw new AtomicError("operation_indeterminate", {
        operation: "op restore",
        sideEffectsPossible: true,
        message: `Operation ${restored.parents.join(", ")} landed before the restore; inspect the journal with atomic_op log.`,
      })
    }
    return { restore: restored.id, view: restored.delta.after.view }
  }

  return {
    async undo(call: AtomicCallOptions, request: GuardRequest) {
      const admitted = await admit(call, request, "undo")
      if (admitted.kind === "refused") return admitted
      const inverse = await client.opUndo({ ...call, id: admitted.target.id })
      await ledger.append([inverse.id])
      const projected = await project(call, inverse.id, inverse.id)
      return { kind: "undone" as const, target: summarize(admitted.target), undo: inverse.id, ...projected }
    },
    async restore(call: AtomicCallOptions, request: GuardRequest & { readonly id: string }) {
      const admitted = await admit(call, request, "restore")
      if (admitted.kind === "refused") return admitted
      const projected = await project(call, admitted.target.id, admitted.head.id)
      return { kind: "restored" as const, target: summarize(admitted.target), ...projected }
    },
  }
}
