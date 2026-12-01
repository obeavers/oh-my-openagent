import type { AtomicTransportCommand } from "@oh-my-opencode/atomic-core"

const DEFAULT_VAULT_LIMIT = 5
const DEFAULT_VAULT_BUDGET_CHARS = 8000

/**
 * Read-only CLI commands verified to have 100% document parity with libatomic 0.22.1.
 * Intentionally excluded (routed to the CLI):
 * - `query entities`: libatomic 0.22.1 EntityQuery returns KGNode without kind/end_line/column/exported.
 * - `session show`: libatomic 0.22.1 /atomic.ProvenanceService/GetSession rejects local calls.
 */
export type NapiOperation =
  | { readonly kind: "status" }
  | { readonly kind: "query_plan"; readonly plan: string }
  | { readonly kind: "query_search"; readonly query: string; readonly limit?: number }
  | {
      readonly kind: "query_code"
      readonly pattern: string
      readonly maxResults?: number
      readonly pathFilter?: string
      readonly fileType?: string
      readonly caseInsensitive: boolean
    }
  | { readonly kind: "query_callers"; readonly symbol: string }
  | { readonly kind: "query_neighbors"; readonly nodeId: string; readonly depth?: 1 | 2 }
  | {
      readonly kind: "vault_context"
      readonly query: readonly string[]
      readonly intent?: string
      readonly files: readonly string[]
      readonly limit: number
      readonly budgetChars: number
      readonly candidatesOnly: boolean
    }

const UINT32_MAX = 0xffff_ffff

function parsePositiveUint32(raw: string): number | undefined {
  if (!/^\d+$/.test(raw)) return undefined
  const parsed = Number(raw)
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > UINT32_MAX) return undefined
  return parsed
}

function hasPrefix(args: readonly string[], prefix: readonly string[]): boolean {
  return args.length >= prefix.length && prefix.every((part, index) => args[index] === part)
}

function parseQuerySearch(args: readonly string[]): NapiOperation | undefined {
  if (!hasPrefix(args, ["query", "search", "--json"])) return undefined
  let limit: number | undefined
  let index = 3
  while (index < args.length && args[index] !== "--") {
    const arg = args[index] ?? ""
    if (arg.startsWith("--limit=") && limit === undefined) {
      limit = parsePositiveUint32(arg.slice("--limit=".length))
      if (limit === undefined) return undefined
      index += 1
      continue
    }
    return undefined
  }
  if (args[index] !== "--" || index + 2 !== args.length) return undefined
  const query = args[index + 1]
  return query === undefined ? undefined : { kind: "query_search", query, limit }
}

function parseQueryCode(args: readonly string[]): NapiOperation | undefined {
  if (!hasPrefix(args, ["query", "code", "--json"])) return undefined
  let maxResults: number | undefined
  let pathFilter: string | undefined
  let fileType: string | undefined
  let caseInsensitive = false
  let index = 3
  while (index < args.length && args[index] !== "--") {
    const arg = args[index] ?? ""
    if (arg.startsWith("--max-results=") && maxResults === undefined) {
      maxResults = parsePositiveUint32(arg.slice("--max-results=".length))
      if (maxResults === undefined) return undefined
    } else if (arg.startsWith("--path-filter=") && pathFilter === undefined) {
      pathFilter = arg.slice("--path-filter=".length)
    } else if (arg.startsWith("--file-type=") && fileType === undefined) {
      fileType = arg.slice("--file-type=".length)
    } else if (arg === "--case-insensitive" && !caseInsensitive) {
      caseInsensitive = true
    } else {
      return undefined
    }
    index += 1
  }
  if (args[index] !== "--" || index + 2 !== args.length) return undefined
  const pattern = args[index + 1]
  if (pattern === undefined) return undefined
  return { kind: "query_code", pattern, maxResults, pathFilter, fileType, caseInsensitive }
}

function parseQueryCallers(args: readonly string[]): NapiOperation | undefined {
  if (args.length !== 5 || !hasPrefix(args, ["query", "callers", "--json", "--"])) return undefined
  const symbol = args[4]
  return symbol === undefined ? undefined : { kind: "query_callers", symbol }
}

function parseQueryNeighbors(args: readonly string[]): NapiOperation | undefined {
  if (!hasPrefix(args, ["query", "neighbors", "--json"])) return undefined
  let depth: 1 | 2 | undefined
  let index = 3
  while (index < args.length && args[index] !== "--") {
    const arg = args[index] ?? ""
    if (arg === "--depth=1" && depth === undefined) depth = 1
    else if (arg === "--depth=2" && depth === undefined) depth = 2
    else return undefined
    index += 1
  }
  if (args[index] !== "--" || index + 2 !== args.length) return undefined
  const nodeId = args[index + 1]
  return nodeId === undefined ? undefined : { kind: "query_neighbors", nodeId, depth }
}

function parseVaultContext(args: readonly string[]): NapiOperation | undefined {
  if (!hasPrefix(args, ["vault", "context", "--json"])) return undefined
  let intent: string | undefined
  const files: string[] = []
  let limit: number | undefined
  let budgetChars: number | undefined
  let candidatesOnly = false
  let index = 3
  while (index < args.length && args[index] !== "--") {
    const arg = args[index] ?? ""
    if (arg.startsWith("--intent=") && intent === undefined) {
      intent = arg.slice("--intent=".length)
    } else if (arg.startsWith("--files=")) {
      files.push(arg.slice("--files=".length))
    } else if (arg.startsWith("--limit=") && limit === undefined) {
      limit = parsePositiveUint32(arg.slice("--limit=".length))
      if (limit === undefined) return undefined
    } else if (arg.startsWith("--budget-chars=") && budgetChars === undefined) {
      budgetChars = parsePositiveUint32(arg.slice("--budget-chars=".length))
      if (budgetChars === undefined) return undefined
    } else if (arg === "--candidates-only" && !candidatesOnly) {
      candidatesOnly = true
    } else {
      return undefined
    }
    index += 1
  }
  const query = args[index] === "--" ? args.slice(index + 1) : []
  if (args[index] !== "--" && index !== args.length) return undefined
  return {
    kind: "vault_context",
    query,
    intent,
    files,
    limit: limit ?? DEFAULT_VAULT_LIMIT,
    budgetChars: budgetChars ?? DEFAULT_VAULT_BUDGET_CHARS,
    candidatesOnly,
  }
}

/**
 * Parses a broker command into an in-process libatomic operation. Returns `undefined` for mutations,
 * unsupported commands, or unrecognized flags so `createNapiTransport` routes them to the CLI.
 */
export function parseNapiOperation(command: AtomicTransportCommand): NapiOperation | undefined {
  if (command.mutation) return undefined
  if (command.operation === "query plan") {
    const exact = command.args.length === 3 && hasPrefix(command.args, ["query", "plan", "--json"])
    return exact && command.stdin !== undefined ? { kind: "query_plan", plan: command.stdin } : undefined
  }
  if (command.stdin !== undefined) return undefined
  switch (command.operation) {
    case "status":
      return command.args.length === 2 && hasPrefix(command.args, ["status", "--json"]) ? { kind: "status" } : undefined
    case "query search":
      return parseQuerySearch(command.args)
    case "query code":
      return parseQueryCode(command.args)
    case "query callers":
      return parseQueryCallers(command.args)
    case "query neighbors":
      return parseQueryNeighbors(command.args)
    case "vault context":
      return parseVaultContext(command.args)
    default:
      return undefined
  }
}
