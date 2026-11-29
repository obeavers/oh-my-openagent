import type * as z from "zod"

import type { AtomicClient } from "./client"
import type { AtomicCallOptions } from "./client-runner"
import { createAtomicOpGuard } from "./op-guard"
import { type AtomicOpLedger, createMemoryOpLedger } from "./op-ledger"
import { createAtomicBatchTransactions } from "./op-transaction"
import type { atomicOperationInputs } from "./operation-input"

type OpInput = z.infer<typeof atomicOperationInputs.atomic_op>

export function createAtomicOpOperations(options: {
  readonly client: AtomicClient
  readonly sessionId: string
  readonly ledger: AtomicOpLedger | undefined
}) {
  const { client, sessionId } = options
  const ledger = options.ledger ?? createMemoryOpLedger()
  const guard = createAtomicOpGuard({ client, sessionId, ledger })
  const batch = createAtomicBatchTransactions({ client, ledger })

  return {
    batch: { begin: batch.begin, settle: batch.settle },
    async execute(args: OpInput, call: AtomicCallOptions, sandbox: boolean) {
      switch (args.operation) {
        case "log":
          return client.opLog({ ...call, limit: args.limit })
        case "show":
          return client.opShow({ ...call, id: args.op_id })
        case "undo": {
          const pending = args.op_id === undefined ? await batch.undoPending(call) : undefined
          return pending ?? guard.undo(call, { id: args.op_id, sandbox })
        }
        case "restore":
          return guard.restore(call, { id: args.op_id, sandbox })
        default: {
          const unreachable: never = args
          return unreachable
        }
      }
    },
  }
}
