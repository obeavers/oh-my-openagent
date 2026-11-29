import type * as z from "zod"
import { type AtomicCallOptions, type AtomicRunner, ATOMIC_VAULT_MUTATION_TIMEOUT_MS } from "./client-runner"
import {
  GitImportPreview,
  GitImportReceipt,
  GitShimPublication,
  GitShimReconciliation,
  GitShimVerification,
} from "./contracts/git-bridge"
import { AtomicError } from "./errors"

type Branch = AtomicCallOptions & { readonly branch: string }
type Publish = Branch & { readonly view: string }

export type AtomicGitOperations = {
  gitImportPreview(call: AtomicCallOptions): Promise<z.output<typeof GitImportPreview>>
  gitImport(call: Branch): Promise<z.output<typeof GitImportReceipt>>
  gitShimVerify(call: AtomicCallOptions): Promise<z.output<typeof GitShimVerification>>
  gitShimReconcile(call: AtomicCallOptions): Promise<z.output<typeof GitShimReconciliation>>
  gitShimPublish(call: Publish): Promise<z.output<typeof GitShimPublication>>
}

const IMPORT = ["git", "import", "--no-color", "--with-crdt"] as const

export function createGitOperations(run: AtomicRunner): AtomicGitOperations {
  function command<T>(call: AtomicCallOptions, request: Parameters<AtomicRunner>[0], contract: z.ZodType<T>) {
    return run(request, call).then((stdout) => {
      const parsed = contract.safeParse(stdout)
      if (parsed.success) return parsed.data
      throw new AtomicError("invalid_response", {
        operation: request.operation,
        sideEffectsPossible: request.mutation,
        diagnostic: stdout,
      })
    })
  }

  return {
    gitImportPreview: (call) =>
      command(
        call,
        {
          operation: "git import preview",
          args: [...IMPORT, "--dry-run"],
          mutation: false,
        },
        GitImportPreview,
      ),
    async gitImport(call) {
      const receipt = await command(
        call,
        {
          operation: "git import",
          args: [...IMPORT, `--branch=${call.branch}`],
          mutation: true,
          capability: "git_import",
          timeoutMs: ATOMIC_VAULT_MUTATION_TIMEOUT_MS,
        },
        GitImportReceipt,
      )
      if (receipt.branch !== call.branch) {
        throw new AtomicError("operation_indeterminate", { operation: "git import", sideEffectsPossible: true })
      }
      return receipt
    },
    gitShimVerify: (call) =>
      command(
        call,
        {
          operation: "git shim verify",
          args: ["git", "shim", "verify", "--no-color"],
          mutation: false,
        },
        GitShimVerification,
      ),
    gitShimReconcile: (call) =>
      command(
        call,
        {
          operation: "git shim reconcile",
          args: ["git", "shim", "reconcile", "--no-color"],
          mutation: true,
          capability: "git_shim_reconcile",
          timeoutMs: ATOMIC_VAULT_MUTATION_TIMEOUT_MS,
        },
        GitShimReconciliation,
      ),
    async gitShimPublish(call) {
      const receipt = await command(
        call,
        {
          operation: "git shim publish",
          args: ["git", "shim", "publish", "--no-color", `--branch=${call.branch}`, "--", call.view],
          mutation: true,
          capability: "git_shim_publish",
          timeoutMs: ATOMIC_VAULT_MUTATION_TIMEOUT_MS,
        },
        GitShimPublication,
      )
      if (receipt.branch !== call.branch || receipt.view !== call.view) {
        throw new AtomicError("operation_indeterminate", { operation: "git shim publish", sideEffectsPossible: true })
      }
      return receipt
    },
  }
}
