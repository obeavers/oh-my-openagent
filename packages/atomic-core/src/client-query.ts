import {
  type AtomicCodeEntity,
  type AtomicCodeMatches,
  type AtomicGraphNode,
  type AtomicNeighbors,
  type AtomicPublicationReport,
  type AtomicQueryAskResult,
  type AtomicQueryCaller,
  type AtomicQueryPlan,
  type AtomicQueryPlanResult,
  type AtomicValidationProfile,
  type AtomicValidationReport,
  AtomicQueryCallersSchema,
  AtomicQueryPlanResultSchema,
  parseAtomicCliDiagnostic,
  parseJsonContract,
} from "./contracts"
import type { AtomicCapability } from "./capabilities"
import {
  ATOMIC_VAULT_MUTATION_TIMEOUT_MS,
  type AtomicCallOptions,
  type AtomicRunner,
  requireRepositoryRelativePath,
} from "./client-runner"
import type { AtomicContracts } from "./contracts/families"
import { AtomicError } from "./errors"

const READ = { sideEffectsPossible: false }
const FULL_CHANGE_HASH = /^[0-9a-z]{16,}$/i

export type AtomicQueryValidateRequest = AtomicCallOptions & {
  readonly profile?: AtomicValidationProfile
  readonly shape?: string
  readonly node?: string
}

export type AtomicQueryOperations = {
  queryValidate(call: AtomicQueryValidateRequest): Promise<AtomicValidationReport>
  queryValidatePublication(call: AtomicCallOptions): Promise<AtomicPublicationReport>
  queryAsk(
    call: AtomicCallOptions & { readonly question: string; readonly maxTurns?: number },
  ): Promise<AtomicQueryAskResult>
  querySearch(
    call: AtomicCallOptions & { readonly query: string; readonly limit?: number },
  ): Promise<readonly AtomicGraphNode[]>
  queryCode(
    call: AtomicCallOptions & AtomicCodeFilters & { readonly pattern: string; readonly limit?: number },
  ): Promise<AtomicCodeMatches>
  queryEntities(call: AtomicCallOptions & { readonly filePath: string }): Promise<readonly AtomicCodeEntity[]>
  queryNeighbors(
    call: AtomicCallOptions & { readonly nodeId: string; readonly depth?: 1 | 2 },
  ): Promise<AtomicNeighbors>
  queryCallers(call: AtomicCallOptions & { readonly symbol: string }): Promise<readonly AtomicQueryCaller[]>
  queryPlan(call: AtomicCallOptions & { readonly plan: AtomicQueryPlan }): Promise<AtomicQueryPlanResult>
  /** True when this binary's `query enrich` accepts `--change <FULL_HASH>` (backed by the shared capability probe). */
  queryEnrichSupported(call: AtomicCallOptions): Promise<boolean>
  /** Incrementally enrich the graph from exactly these recorded changes; never the whole-VCS rebuild. */
  queryEnrich(call: AtomicCallOptions & { readonly changes: readonly string[] }): Promise<void>
}

export type AtomicCodeFilters = {
  readonly pathFilter?: string
  readonly fileType?: string
  readonly caseInsensitive?: boolean
}

export function createQueryOperations(
  run: AtomicRunner,
  contracts: AtomicContracts,
  supportsCapability: (name: AtomicCapability) => Promise<boolean | undefined>,
): AtomicQueryOperations {
  async function runValidate<T extends AtomicValidationReport>(
    call: AtomicQueryValidateRequest,
    parse: (stdout: string) => T,
  ): Promise<T> {
    const operation = "query validate"
    const profile = call.profile ?? "projection"
    const args = [
      "query",
      "validate",
      "--profile",
      profile,
      "--format",
      "json",
      ...(call.shape === undefined ? [] : [`--shape=${call.shape}`]),
      ...(call.node === undefined ? [] : [`--node=${call.node}`]),
    ]
    const stdout = await run(
      {
        operation,
        args,
        capability: "query_validate",
        mutation: false,
        acceptsReport: (exitCode, stdout, stderr) => {
          if (exitCode !== 1 || parseAtomicCliDiagnostic(stderr)?.form === "usage") return false
          try {
            const report = parse(stdout)
            return !report.conforms
          } catch {
            return false
          }
        },
      },
      call,
    )
    return parse(stdout)
  }

  return {
    queryValidate(call) {
      const parse = (stdout: string) =>
        parseJsonContract(contracts.queryValidateReport, stdout, { operation: "query validate", ...READ })
      return runValidate(call, parse)
    },
    queryValidatePublication(call) {
      const parse = (stdout: string) =>
        parseJsonContract(contracts.queryValidate, stdout, { operation: "query validate", ...READ })
      return runValidate({ ...call, profile: "publication" }, parse)
    },
    async queryAsk(call) {
      const maxTurns = call.maxTurns === undefined ? [] : [`--max-turns=${call.maxTurns}`]
      const args = ["query", "ask", "--json", ...maxTurns, "--", call.question]
      const stdout = await run(
        {
          operation: "query ask",
          args,
          capability: "query_ask",
          mutation: false,
          timeoutMs: ATOMIC_VAULT_MUTATION_TIMEOUT_MS,
        },
        call,
      )
      return parseJsonContract(contracts.queryAsk, stdout, { operation: "query ask", ...READ })
    },
    async querySearch(call) {
      const limit = call.limit === undefined ? [] : [`--limit=${call.limit}`]
      const args = ["query", "search", "--json", ...limit, "--", call.query]
      const stdout = await run({ operation: "query search", args, mutation: false }, call)
      return parseJsonContract(contracts.querySearch, stdout, { operation: "query search", ...READ })
    },
    async queryCode(call) {
      const limit = call.limit === undefined ? [] : [`--max-results=${call.limit}`]
      const filters = [
        ...(call.pathFilter === undefined ? [] : [`--path-filter=${call.pathFilter}`]),
        ...(call.fileType === undefined ? [] : [`--file-type=${call.fileType}`]),
        ...(call.caseInsensitive === true ? ["--case-insensitive"] : []),
      ]
      const args = ["query", "code", "--json", ...limit, ...filters, "--", call.pattern]
      const stdout = await run({ operation: "query code", args, mutation: false }, call)
      return parseJsonContract(contracts.queryCode, stdout, { operation: "query code", ...READ })
    },
    async queryEntities(call) {
      const filePath = requireRepositoryRelativePath(call.filePath, "query entities")
      const args = ["query", "entities", "--json", "--", filePath]
      const stdout = await run({ operation: "query entities", args, mutation: false }, call)
      return parseJsonContract(contracts.queryEntities, stdout, { operation: "query entities", ...READ })
    },
    async queryNeighbors(call) {
      const depth = call.depth === undefined ? [] : [`--depth=${call.depth}`]
      const args = ["query", "neighbors", "--json", ...depth, "--", call.nodeId]
      const stdout = await run({ operation: "query neighbors", args, mutation: false }, call)
      return parseJsonContract(contracts.queryNeighbors, stdout, { operation: "query neighbors", ...READ })
    },
    async queryCallers(call) {
      const args = ["query", "callers", "--json", "--", call.symbol]
      const stdout = await run({ operation: "query callers", args, mutation: false }, call)
      return parseJsonContract(AtomicQueryCallersSchema, stdout, { operation: "query callers", ...READ })
    },
    async queryEnrichSupported() {
      return (await supportsCapability("query_enrich")) === true
    },
    async queryEnrich(call) {
      const operation = "query enrich"
      if (call.changes.length === 0 || call.changes.some((hash) => !FULL_CHANGE_HASH.test(hash))) {
        throw new AtomicError("invalid_input", {
          operation,
          sideEffectsPossible: false,
          message: "query enrich needs at least one full recorded change hash",
        })
      }
      const args = ["query", "enrich", ...call.changes.map((hash) => `--change=${hash}`)]
      await run(
        { operation, args, mutation: true, capability: "query_enrich", timeoutMs: ATOMIC_VAULT_MUTATION_TIMEOUT_MS },
        call,
      )
    },
    async queryPlan(call) {
      const args = ["query", "plan", "--json"]
      const stdout = await run(
        { operation: "query plan", args, stdin: JSON.stringify(call.plan), capability: "query_plan", mutation: false },
        call,
      )
      return parseJsonContract(AtomicQueryPlanResultSchema, stdout, { operation: "query plan", ...READ })
    },
  }
}
