import {
  type AtomicCodeEntity,
  type AtomicCodeMatches,
  type AtomicGraphNode,
  type AtomicNeighbors,
  type AtomicPublicationReport,
  type AtomicQueryCaller,
  type AtomicQueryPlan,
  type AtomicQueryPlanResult,
  AtomicQueryCallersSchema,
  AtomicQueryPlanResultSchema,
  parseJsonContract,
} from "./contracts"
import { type AtomicCallOptions, type AtomicRunner, requireRepositoryRelativePath } from "./client-runner"
import type { AtomicContracts } from "./contracts/families"

const READ = { sideEffectsPossible: false }

export type AtomicQueryOperations = {
  queryValidatePublication(call: AtomicCallOptions): Promise<AtomicPublicationReport>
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
}

export type AtomicCodeFilters = {
  readonly pathFilter?: string
  readonly fileType?: string
  readonly caseInsensitive?: boolean
}

export function createQueryOperations(run: AtomicRunner, contracts: AtomicContracts): AtomicQueryOperations {
  return {
    async queryValidatePublication(call) {
      const operation = "query validate"
      const parse = (stdout: string) => parseJsonContract(contracts.queryValidate, stdout, { operation, ...READ })
      const stdout = await run(
        {
          operation,
          args: ["query", "validate", "--profile", "publication", "--format", "json"],
          capability: "query_validate",
          mutation: false,
          acceptsReport: (exitCode, stdout, stderr) =>
            exitCode === 1 &&
            /^✗ SHACL validation found \d+ result\(s\) that prevent conformance$/.test(stderr.trim()) &&
            !parse(stdout).conforms,
        },
        call,
      )
      return parse(stdout)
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
    async queryPlan(call) {
      const args = ["query", "plan", "--json"]
      const stdout = await run(
        { operation: "query plan", args, stdin: JSON.stringify(call.plan), mutation: false },
        call,
      )
      return parseJsonContract(AtomicQueryPlanResultSchema, stdout, { operation: "query plan", ...READ })
    },
  }
}
