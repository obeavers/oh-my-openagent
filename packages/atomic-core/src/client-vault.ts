import {
  type AtomicConformance,
  type AtomicMemoryCreated,
  type AtomicMemoryDocument,
  type AtomicMemoryKind,
  type AtomicMemorySummary,
  type AtomicMemoryVerification,
  type AtomicVaultContext,
  type AtomicVaultCandidate,
  type AtomicVaultEntry,
  AtomicGoalSummariesSchema,
  AtomicVaultCandidatesSchema,
  AtomicVaultEntrySchema,
  parseAtomicCliDiagnostic,
  parseJsonContract,
} from "./contracts"
import type { AtomicContracts } from "./contracts/families"
import {
  ATOMIC_VAULT_MUTATION_TIMEOUT_MS,
  type AtomicCallOptions,
  type AtomicCommand,
  type AtomicRunner,
  requireRepositoryRelativePath,
} from "./client-runner"
import { AtomicError } from "./errors"

const ATOMIC_CONTEXT_OUTPUT_LIMIT_BYTES = 128 * 1024
const ATOMIC_CONTEXT_TIMEOUT_MS = 1000

export type AtomicVaultContextRequest = AtomicCallOptions & {
  readonly query?: readonly string[]
  readonly intentId?: string
  readonly files?: readonly string[]
  readonly limit?: number
  readonly budgetChars?: number
  readonly candidatesOnly?: boolean
  readonly timeoutMs?: number
}

export type AtomicMemoryRequest = AtomicCallOptions & {
  readonly kind: AtomicMemoryKind
  readonly text: string
  readonly derivedFrom?: readonly string[]
  readonly about?: readonly string[]
}

export type AtomicVaultOperations = {
  vaultContext(call: AtomicVaultContextRequest): Promise<AtomicVaultContext>
  vaultCandidates(call: AtomicVaultContextRequest): Promise<readonly AtomicVaultCandidate[]>
  vaultPull(call: AtomicCallOptions & { readonly path: string; readonly revision: string }): Promise<AtomicVaultEntry>
  vaultGoalSummaries(call: AtomicCallOptions & { readonly goal: string }): Promise<Record<string, unknown>>
  vaultSync(call: AtomicCallOptions): Promise<void>
  memoryNew(call: AtomicMemoryRequest): Promise<AtomicMemoryCreated>
  memoryValidate(call: AtomicCallOptions & { readonly id: string }): Promise<AtomicConformance>
  memoryAttest(call: AtomicCallOptions & { readonly id: string }): Promise<AtomicConformance>
  memoryList(call: AtomicCallOptions & { readonly limit?: number }): Promise<readonly AtomicMemorySummary[]>
  memoryShow(call: AtomicCallOptions & { readonly id: string }): Promise<AtomicMemoryDocument>
  memoryVerify(call: AtomicCallOptions & { readonly id: string }): Promise<AtomicMemoryVerification>
}

export async function runConformance(
  run: AtomicRunner,
  contracts: AtomicContracts,
  command: AtomicCommand,
  call: AtomicCallOptions,
): Promise<AtomicConformance> {
  const conformance = contracts.parseConformance(await run(command, call))
  if (conformance === undefined) {
    throw new AtomicError("invalid_response", {
      operation: command.operation,
      sideEffectsPossible: command.mutation,
      message: `atomic ${command.operation} printed no conformance verdict`,
    })
  }
  return conformance
}

function contextArgs(call: AtomicVaultContextRequest): readonly string[] {
  const files = (call.files ?? []).map((file) => `--files=${requireRepositoryRelativePath(file, "vault context")}`)
  return [
    "vault",
    "context",
    "--json",
    ...(call.intentId === undefined ? [] : [`--intent=${call.intentId}`]),
    ...files,
    ...(call.limit === undefined ? [] : [`--limit=${call.limit}`]),
    ...(call.budgetChars === undefined ? [] : [`--budget-chars=${call.budgetChars}`]),
    ...(call.candidatesOnly === true ? ["--candidates-only"] : []),
    ...(call.query === undefined || call.query.length === 0 ? [] : ["--", ...call.query]),
  ]
}

function listFlag(flag: string, values: readonly string[] | undefined): readonly string[] {
  return values === undefined || values.length === 0 ? [] : [`${flag}=${values.join(",")}`]
}

export function createVaultOperations(run: AtomicRunner, contracts: AtomicContracts): AtomicVaultOperations {
  return {
    async vaultCandidates(call) {
      const operation = "vault context"
      const stdout = await run(
        {
          operation,
          args: contextArgs({ ...call, candidatesOnly: true }),
          capability: "vault_candidates_only",
          mutation: false,
          timeoutMs: call.timeoutMs ?? ATOMIC_CONTEXT_TIMEOUT_MS,
          outputLimitBytes: ATOMIC_CONTEXT_OUTPUT_LIMIT_BYTES,
        },
        call,
      )
      return parseJsonContract(AtomicVaultCandidatesSchema, stdout, { operation, sideEffectsPossible: false })
        .candidates
    },
    async vaultPull(call) {
      const operation = "vault show"
      const path = requireRepositoryRelativePath(call.path, operation)
      const refuse = () => new AtomicError("untrusted_historical_data", { operation, sideEffectsPossible: false })
      try {
        const stdout = await run(
          {
            operation,
            args: ["vault", "show", `--revision=${call.revision}`, "--json", "--", path],
            mutation: false,
            outputLimitBytes: ATOMIC_CONTEXT_OUTPUT_LIMIT_BYTES,
          },
          call,
        )
        const entry = parseJsonContract(AtomicVaultEntrySchema, stdout, { operation, sideEffectsPossible: false })
        if (
          entry.path !== path ||
          entry.revision_hash !== call.revision ||
          entry.content_authority !== "trusted_current_data"
        )
          throw refuse()
        return entry
      } catch (error) {
        if (
          error instanceof AtomicError &&
          ["invalid_input", "invalid_response", "command_failed"].includes(error.code)
        )
          throw refuse()
        throw error
      }
    },
    async vaultGoalSummaries(call) {
      const operation = "vault summaries"
      const stdout = await run(
        { operation, args: ["vault", "summaries", `--goal=${call.goal}`, "--json"], mutation: false },
        call,
      )
      return parseJsonContract(AtomicGoalSummariesSchema, stdout, { operation, sideEffectsPossible: false })
    },
    async vaultContext(call) {
      const command = {
        operation: "vault context",
        args: contextArgs(call),
        mutation: false,
        capability: call.candidatesOnly === true ? "vault_candidates_only" : undefined,
        timeoutMs: call.timeoutMs ?? ATOMIC_CONTEXT_TIMEOUT_MS,
        outputLimitBytes: ATOMIC_CONTEXT_OUTPUT_LIMIT_BYTES,
      } as const
      const stdout = await run(command, call)
      return parseJsonContract(contracts.vaultContext, stdout, {
        operation: "vault context",
        sideEffectsPossible: false,
      })
    },
    async vaultSync(call) {
      const command = {
        operation: "vault sync",
        args: ["vault", "sync"],
        mutation: true,
        capability: "vault_sync",
      } as const
      await run({ ...command, timeoutMs: ATOMIC_VAULT_MUTATION_TIMEOUT_MS }, call)
    },
    async memoryNew(call) {
      const args = [
        "memory",
        "new",
        `--kind=${call.kind}`,
        `--text=${call.text}`,
        ...listFlag("--derived-from", call.derivedFrom),
        ...listFlag("--about", call.about),
        "--json",
      ]
      const command = {
        operation: "memory new",
        args,
        mutation: true,
        capability: "memory_new",
        timeoutMs: ATOMIC_VAULT_MUTATION_TIMEOUT_MS,
      } as const
      const stdout = await run(command, call)
      return parseJsonContract(contracts.memoryCreated, stdout, {
        operation: "memory new",
        sideEffectsPossible: true,
      })
    },
    memoryValidate(call) {
      return runConformance(
        run,
        contracts,
        {
          operation: "memory validate",
          args: ["memory", "validate", "--json", "--", call.id],
          mutation: false,
          acceptedExitCodes: [0, 2],
          acceptsReport: (exitCode, stdout, stderr) => {
            if (exitCode !== 2 || parseAtomicCliDiagnostic(stderr)?.form === "usage") return false
            const report = contracts.parseConformance(stdout)
            return report !== undefined && !report.conforms
          },
        },
        call,
      )
    },
    memoryAttest(call) {
      const args = ["memory", "attest", "--", call.id]
      return runConformance(
        run,
        contracts,
        {
          operation: "memory attest",
          args,
          mutation: true,
          capability: "memory_attest",
          timeoutMs: ATOMIC_VAULT_MUTATION_TIMEOUT_MS,
        },
        call,
      )
    },
    async memoryList(call) {
      const limit = call.limit === undefined ? [] : [`--limit=${call.limit}`]
      const stdout = await run(
        { operation: "memory list", args: ["memory", "list", "--json", ...limit], mutation: false },
        call,
      )
      return parseJsonContract(contracts.memories, stdout, { operation: "memory list", sideEffectsPossible: false })
    },
    async memoryShow(call) {
      const stdout = await run(
        { operation: "memory show", args: ["memory", "show", "--json", "--", call.id], mutation: false },
        call,
      )
      return parseJsonContract(contracts.memoryDocument, stdout, {
        operation: "memory show",
        sideEffectsPossible: false,
      })
    },
    async memoryVerify(call) {
      const stdout = await run(
        { operation: "memory verify", args: ["memory", "verify", "--", call.id], mutation: false },
        call,
      )
      const verification = contracts.parseMemoryVerification(stdout)
      if (verification === undefined) {
        throw new AtomicError("invalid_response", {
          operation: "memory verify",
          sideEffectsPossible: false,
          message: "atomic memory verify exited 0 without a verified signature line",
        })
      }
      return verification
    },
  }
}
