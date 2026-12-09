import type { AtomicTransportCommand } from "@oh-my-opencode/atomic-core"

const DEFAULT_VAULT_LIMIT = 5
const DEFAULT_VAULT_BUDGET_CHARS = 8000

/**
 * Read-only CLI commands verified to have 100% document parity with libatomic 0.22.1 / 0.23.0.
 * Intentionally excluded (routed to the CLI):
 * - `query entities`: EntityQuery returns KGNode without kind/end_line/column/exported.
 * - `session show`: /atomic.ProvenanceService/GetSession rejects local calls.
 * - `triage candidates`: libatomic 0.23.0 /atomic.TriageService/ListTriageCandidates rejects local calls.
 * - `change`: /atomic.RepositoryQueryService/GetChange omits decoded hunks outside binary change_bundle.
 * - `vault show`: /atomic.VaultService/GetVaultEntry does not accept revision or return content_authority.
 */
export type NapiOperation =
  | { readonly kind: "status" }
  | { readonly kind: "view_list" }
  | {
      readonly kind: "review"
      readonly turn?: string
      readonly intent?: string
      readonly change?: string
      readonly view?: string
      readonly fromView?: string
      readonly toView?: string
    }
  | {
      readonly kind: "log"
      readonly limit?: number
      readonly view?: string
      readonly path?: string
      readonly all: boolean
      readonly tagsOnly: boolean
    }
  | { readonly kind: "intent_list" }
  | { readonly kind: "memory_list"; readonly limit?: number }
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

function readOptionValue(
  args: readonly string[],
  index: number,
  names: readonly string[],
): { readonly value: string; readonly nextIndex: number } | undefined {
  const arg = args[index] ?? ""
  for (const name of names) {
    if (arg.startsWith(`${name}=`)) {
      const value = arg.slice(name.length + 1)
      return value.length > 0 ? { value, nextIndex: index + 1 } : undefined
    }
    if (arg === name) {
      const next = args[index + 1]
      return next !== undefined && next.length > 0 && !next.startsWith("-")
        ? { value: next, nextIndex: index + 2 }
        : undefined
    }
  }
  return undefined
}

function parseViewList(args: readonly string[]): NapiOperation | undefined {
  if (!hasPrefix(args, ["view", "list"])) return undefined
  let json = false
  let all = false
  for (let index = 2; index < args.length; index += 1) {
    const arg = args[index] ?? ""
    if (arg === "--json" && !json) json = true
    else if ((arg === "--all" || arg === "-a") && !all) all = true
    else if (arg === "--no-color") continue
    else return undefined
  }
  return json ? { kind: "view_list" } : undefined
}

function parseReview(args: readonly string[]): NapiOperation | undefined {
  if (!hasPrefix(args, ["review"])) return undefined
  let json = false
  let turn: string | undefined
  let intent: string | undefined
  let change: string | undefined
  let view: string | undefined
  let fromView: string | undefined
  let toView: string | undefined
  let index = 1
  while (index < args.length) {
    const arg = args[index] ?? ""
    if (arg === "--json" && !json) {
      json = true
      index += 1
      continue
    }
    if (arg === "--no-color") {
      index += 1
      continue
    }
    const turnOpt = turn === undefined ? readOptionValue(args, index, ["--turn"]) : undefined
    if (turnOpt !== undefined) {
      turn = turnOpt.value
      index = turnOpt.nextIndex
      continue
    }
    const intentOpt = intent === undefined ? readOptionValue(args, index, ["--intent"]) : undefined
    if (intentOpt !== undefined) {
      intent = intentOpt.value
      index = intentOpt.nextIndex
      continue
    }
    const changeOpt = change === undefined ? readOptionValue(args, index, ["--change"]) : undefined
    if (changeOpt !== undefined) {
      change = changeOpt.value
      index = changeOpt.nextIndex
      continue
    }
    const viewOpt = view === undefined ? readOptionValue(args, index, ["--view"]) : undefined
    if (viewOpt !== undefined) {
      view = viewOpt.value
      index = viewOpt.nextIndex
      continue
    }
    const fromOpt = fromView === undefined ? readOptionValue(args, index, ["--from"]) : undefined
    if (fromOpt !== undefined) {
      fromView = fromOpt.value
      index = fromOpt.nextIndex
      continue
    }
    const toOpt = toView === undefined ? readOptionValue(args, index, ["--to"]) : undefined
    if (toOpt !== undefined) {
      toView = toOpt.value
      index = toOpt.nextIndex
      continue
    }
    return undefined
  }
  if (!json) return undefined
  if ((fromView !== undefined) !== (toView !== undefined)) return undefined
  const targetCount =
    Number(turn !== undefined) +
    Number(intent !== undefined) +
    Number(change !== undefined) +
    Number(view !== undefined) +
    Number(fromView !== undefined)
  if (targetCount !== 1) return undefined
  return { kind: "review", turn, intent, change, view, fromView, toView }
}

function parseLog(args: readonly string[]): NapiOperation | undefined {
  if (!hasPrefix(args, ["log"])) return undefined
  let json = false
  let limit: number | undefined
  let view: string | undefined
  let path: string | undefined
  let all = false
  let tagsOnly = false
  let index = 1
  while (index < args.length) {
    const arg = args[index] ?? ""
    if (arg === "--no-color") {
      index += 1
      continue
    }
    if (arg === "--all" && !all) {
      all = true
      index += 1
      continue
    }
    if (arg === "--tags-only" && !tagsOnly) {
      tagsOnly = true
      index += 1
      continue
    }
    const formatOpt = !json ? readOptionValue(args, index, ["--format", "-f"]) : undefined
    if (formatOpt !== undefined) {
      if (formatOpt.value !== "json") return undefined
      json = true
      index = formatOpt.nextIndex
      continue
    }
    const countOpt = limit === undefined ? readOptionValue(args, index, ["--count", "-n"]) : undefined
    if (countOpt !== undefined) {
      limit = parsePositiveUint32(countOpt.value)
      if (limit === undefined) return undefined
      index = countOpt.nextIndex
      continue
    }
    const viewOpt = view === undefined ? readOptionValue(args, index, ["--view"]) : undefined
    if (viewOpt !== undefined) {
      view = viewOpt.value
      index = viewOpt.nextIndex
      continue
    }
    const pathOpt = path === undefined ? readOptionValue(args, index, ["--path"]) : undefined
    if (pathOpt !== undefined) {
      path = pathOpt.value
      index = pathOpt.nextIndex
      continue
    }
    return undefined
  }
  return json ? { kind: "log", limit, view, path, all, tagsOnly } : undefined
}

function parseIntentList(args: readonly string[]): NapiOperation | undefined {
  if (!hasPrefix(args, ["intent", "list"])) return undefined
  let json = false
  for (let index = 2; index < args.length; index += 1) {
    const arg = args[index] ?? ""
    if (arg === "--json" && !json) json = true
    else if (arg === "--no-color") continue
    else return undefined
  }
  return json ? { kind: "intent_list" } : undefined
}

function parseMemoryList(args: readonly string[]): NapiOperation | undefined {
  if (!hasPrefix(args, ["memory", "list"])) return undefined
  let json = false
  let limit: number | undefined
  let index = 2
  while (index < args.length) {
    const arg = args[index] ?? ""
    if (arg === "--json" && !json) {
      json = true
      index += 1
      continue
    }
    if (arg === "--no-color") {
      index += 1
      continue
    }
    const limitOpt = limit === undefined ? readOptionValue(args, index, ["--limit"]) : undefined
    if (limitOpt !== undefined) {
      limit = parsePositiveUint32(limitOpt.value)
      if (limit === undefined) return undefined
      index = limitOpt.nextIndex
      continue
    }
    return undefined
  }
  return json ? { kind: "memory_list", limit } : undefined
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
  if (command.mutation || command.acceptsReport !== undefined || command.acceptedExitCodes !== undefined) {
    return undefined
  }
  if (command.operation === "query plan") {
    const exact = command.args.length === 3 && hasPrefix(command.args, ["query", "plan", "--json"])
    return exact && command.stdin !== undefined ? { kind: "query_plan", plan: command.stdin } : undefined
  }
  if (command.stdin !== undefined) return undefined
  switch (command.operation) {
    case "status":
      return command.args.length === 2 && hasPrefix(command.args, ["status", "--json"]) ? { kind: "status" } : undefined
    case "view list":
      return parseViewList(command.args)
    case "review":
      return parseReview(command.args)
    case "log":
      return parseLog(command.args)
    case "intent list":
      return parseIntentList(command.args)
    case "memory list":
      return parseMemoryList(command.args)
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
