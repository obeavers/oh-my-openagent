import type { AtomicClient } from "./client"
import type { AtomicCallOptions } from "./client-runner"
import type { AtomicCodeEntity } from "./contracts"

const MAX_FILES = 8
const MAX_SYMBOLS = 6
const MAX_CALLERS = 4
const REVIEW_ROLES = new Set(["reviewer", "planner", "momus", "prometheus"])

export function needsContextEntities(request: {
  readonly files: readonly string[]
  readonly query?: string
  readonly role?: string
}): boolean {
  if (request.files.length === 0) return false
  const role = request.role?.toLowerCase()
  if (role !== undefined && REVIEW_ROLES.has(role)) return true
  return (request.query?.match(/[\p{L}\p{N}_$]+/gu)?.length ?? 0) > 0
}

export async function loadContextEntities(
  client: Pick<AtomicClient, "queryEntities">,
  call: AtomicCallOptions,
  files: readonly string[],
): Promise<readonly AtomicCodeEntity[]> {
  const batches = await Promise.all(
    files.slice(0, MAX_FILES).map((filePath) => client.queryEntities({ ...call, filePath })),
  )
  return batches.flat()
}

export function selectContextSymbols(
  entities: readonly AtomicCodeEntity[],
  request: { readonly query?: string; readonly role?: string },
): readonly AtomicCodeEntity[] {
  const role = request.role?.toLowerCase()
  const includeAll = role !== undefined && REVIEW_ROLES.has(role)
  const words = new Set(request.query?.match(/[\p{L}\p{N}_$]+/gu))
  if (!includeAll && words.size === 0) return []
  return entities.filter(({ name }) => includeAll || words.has(name)).slice(0, MAX_SYMBOLS)
}

export async function contextSymbols(
  client: Pick<AtomicClient, "queryEntities">,
  call: AtomicCallOptions,
  request: { readonly files: readonly string[]; readonly query?: string; readonly role?: string },
): Promise<readonly AtomicCodeEntity[]> {
  if (!needsContextEntities(request)) return []
  return selectContextSymbols(await loadContextEntities(client, call, request.files), request)
}

export async function renderCodeNeighborhood(
  client: Pick<AtomicClient, "queryCallers">,
  call: AtomicCallOptions,
  symbols: readonly AtomicCodeEntity[],
): Promise<readonly string[]> {
  return (
    await Promise.all(
      symbols.map(async ({ file, name, line, signature }) => {
        const callers = await client.queryCallers({ ...call, symbol: `${file}#${name}` })
        return [
          `${file}:${line} ${signature || name}`,
          ...callers.slice(0, MAX_CALLERS).map((caller) => `  caller: ${caller.path}:${caller.line} ${caller.name}`),
        ]
      }),
    )
  ).flat()
}
