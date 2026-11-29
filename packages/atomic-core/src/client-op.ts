import {
  type AtomicOpDetail,
  AtomicOpDetailSchema,
  type AtomicOpLog,
  AtomicOpLogSchema,
  type AtomicViewSplitPreview,
  parseAtomicViewSplitPreview,
  parseJsonContract,
} from "./contracts"
import {
  ATOMIC_VAULT_MUTATION_TIMEOUT_MS,
  type AtomicCallOptions,
  type AtomicRunner,
  requireRepositoryRelativePath,
} from "./client-runner"

type OpTarget = AtomicCallOptions & { readonly id: string }

export type AtomicOpOperations = {
  opLog(call: AtomicCallOptions & { readonly limit?: number }): Promise<AtomicOpLog>
  opShow(call: OpTarget): Promise<AtomicOpDetail>
  opUndo(call: OpTarget): Promise<AtomicOpDetail>
  opRestore(call: OpTarget): Promise<AtomicOpDetail>
  restorePaths(call: AtomicCallOptions & { readonly paths: readonly string[] }): Promise<void>
  viewSplitPreview(
    call: AtomicCallOptions & { readonly from: string; readonly name: string; readonly change: string },
  ): Promise<AtomicViewSplitPreview>
}

export function createOpOperations(run: AtomicRunner): AtomicOpOperations {
  async function detail(verb: "show" | "undo" | "restore", call: OpTarget): Promise<AtomicOpDetail> {
    const operation = `op ${verb}`
    const mutation = verb !== "show"
    const args = ["op", verb, "--json", "--", call.id]
    const stdout = await run(
      verb === "show"
        ? { operation, args, mutation: false }
        : {
            operation,
            args,
            mutation: true,
            capability: verb === "undo" ? "op_undo" : "op_restore",
            timeoutMs: ATOMIC_VAULT_MUTATION_TIMEOUT_MS,
          },
      call,
    )
    return parseJsonContract(AtomicOpDetailSchema, stdout, { operation, sideEffectsPossible: mutation })
  }

  return {
    async opLog(call) {
      const limit = call.limit === undefined ? [] : [`--limit=${call.limit}`]
      const stdout = await run({ operation: "op log", args: ["op", "log", "--json", ...limit], mutation: false }, call)
      return parseJsonContract(AtomicOpLogSchema, stdout, { operation: "op log", sideEffectsPossible: false })
    },
    opShow: (call) => detail("show", call),
    opUndo: (call) => detail("undo", call),
    opRestore: (call) => detail("restore", call),
    async restorePaths(call) {
      const paths = call.paths.map((path) => requireRepositoryRelativePath(path, "restore"))
      if (paths.length === 0) return
      await run(
        {
          operation: "restore",
          args: ["restore", "--", ...paths],
          mutation: true,
          capability: "restore_files",
          timeoutMs: ATOMIC_VAULT_MUTATION_TIMEOUT_MS,
        },
        call,
      )
    },
    async viewSplitPreview(call) {
      const args = ["view", "split", `--from=${call.from}`, "--cascade", "--dry-run", "--", call.name, call.change]
      return parseAtomicViewSplitPreview(await run({ operation: "view split", args, mutation: false }, call))
    },
  }
}
