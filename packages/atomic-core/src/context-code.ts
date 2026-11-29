import type { AtomicClient } from "./client"
import type { AtomicCallOptions } from "./client-runner"
import type { AtomicCodeEntity } from "./contracts"

const MAX_FILES = 8
const MAX_SYMBOLS = 6
const MAX_CALLERS = 4

export async function contextSymbols(
  client: Pick<AtomicClient, "queryEntities">,
  call: AtomicCallOptions,
  request: { readonly files: readonly string[]; readonly query?: string; readonly role?: string },
): Promise<readonly AtomicCodeEntity[]> {
  const role = request.role?.toLowerCase()
  const includeAll = role === "reviewer" || role === "planner" || role === "momus" || role === "prometheus"
  const words = new Set(request.query?.match(/[\p{L}\p{N}_$]+/gu))
  if (!includeAll && words.size === 0) return []
  const batches = await Promise.all(
    request.files.slice(0, MAX_FILES).map((filePath) => client.queryEntities({ ...call, filePath })),
  )
  return batches
    .flat()
    .filter(({ name }) => includeAll || words.has(name))
    .slice(0, MAX_SYMBOLS)
}

export async function renderCodeNeighborhood(
  client: Pick<AtomicClient, "queryCallers">,
  call: AtomicCallOptions,
  symbols: readonly AtomicCodeEntity[],
): Promise<readonly string[]> {
  return (
    await Promise.all(
      symbols.map(async ({ file, name, line, signature }) => {
        const callers = await client.queryCallers({ ...call, selector: `${file}#${name}` })
        return [
          `${file}:${line} ${signature || name}`,
          ...callers.slice(0, MAX_CALLERS).map((caller) => `  caller: ${caller.path}:${caller.line} ${caller.name}`),
        ]
      }),
    )
  ).flat()
}
