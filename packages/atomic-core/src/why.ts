import type { AtomicClient } from "./client"
import type { AtomicCallOptions } from "./client-runner"
import type { AtomicChange, AtomicIntentDocument, AtomicProvenanceTrace, AtomicSignedProvenance } from "./contracts"
import { AtomicError } from "./errors"

const WORKFLOW = "https://atomic.dev/ns/workflow#"
const MAX_CACHED_CHANGES = 256
type Metadata = { readonly change: AtomicChange; readonly trace: AtomicProvenanceTrace | null }
type WhyClient = Pick<
  AtomicClient,
  "blame" | "change" | "provenanceTrace" | "queryEntities" | "queryNeighbors" | "intentShow"
>
const caches = new WeakMap<WhyClient, Map<string, Metadata>>()

async function metadata(client: WhyClient, call: AtomicCallOptions, hash: string, sign?: boolean): Promise<Metadata> {
  if (sign) {
    const change = await client.change({ ...call, hash })
    if (change.hash !== hash) {
      throw new AtomicError("invalid_response", { operation: "atomic why change", sideEffectsPossible: false })
    }
    const trace: AtomicSignedProvenance | null = change.has_provenance
      ? await client.provenanceTrace({ ...call, hash, sign: true })
      : null
    if (trace !== null && trace["@id"] !== `urn:atomic:provgraph:${hash}`) {
      throw new AtomicError("invalid_response", { operation: "atomic why trace", sideEffectsPossible: false })
    }
    return { change, trace }
  }
  const cache = caches.get(client) ?? new Map<string, Metadata>()
  caches.set(client, cache)
  const cached = cache.get(hash)
  if (cached !== undefined) return cached
  const change = await client.change({ ...call, hash })
  if (change.hash !== hash) {
    throw new AtomicError("invalid_response", { operation: "atomic why change", sideEffectsPossible: false })
  }
  const trace = change.has_provenance ? await client.provenanceTrace({ ...call, hash }) : null
  if (trace !== null && trace["@id"] !== `urn:atomic:provgraph:${hash}`) {
    throw new AtomicError("invalid_response", { operation: "atomic why trace", sideEffectsPossible: false })
  }
  if (cache.size >= MAX_CACHED_CHANGES) {
    const oldest = cache.keys().next().value
    if (oldest !== undefined) cache.delete(oldest)
  }
  const result = { change, trace }
  cache.set(hash, result)
  return result
}

async function linkedIntents(
  client: WhyClient,
  call: AtomicCallOptions,
  hash: string,
): Promise<readonly AtomicIntentDocument[]> {
  const changeId = `urn:atomic:change:blake3-256:${hash}`
  const { edges } = await client.queryNeighbors({ ...call, nodeId: changeId, depth: 2 })
  const turns = new Set(
    edges
      .filter((edge) => edge.kind === `${WORKFLOW}generatedChange` && edge.to_id === changeId)
      .map((edge) => edge.from_id),
  )
  const ids = new Set(
    edges.flatMap((edge) => {
      if (edge.kind !== `${WORKFLOW}hasPlan` || !turns.has(edge.from_id)) return []
      const id = /^urn:atomic:project:[A-Z2-7]{52}:intent:([0-9A-Z]{26})$/.exec(edge.to_id)?.[1]
      return id === undefined ? [] : [id]
    }),
  )
  if (ids.size === 0) return []
  return Promise.all([...ids].map((id) => client.intentShow({ ...call, id })))
}

export async function readAtomicWhy(
  client: WhyClient,
  input: AtomicCallOptions & {
    readonly path: string
    readonly line?: number
    readonly symbol?: string
    readonly editText?: string
    readonly sign?: boolean
  },
) {
  const { cwd, signal, path, line, symbol, editText, sign } = input
  const call = { cwd, signal }
  const lines = await client.blame({ ...call, path })
  const matches =
    symbol === undefined
      ? undefined
      : (await client.queryEntities({ ...call, filePath: path })).filter(
          (entity) =>
            entity.name === symbol && (line === undefined || (entity.line <= line && line <= entity.end_line)),
        )
  if (matches !== undefined && matches.length !== 1) return null
  const textMatches = editText === undefined ? [] : lines.filter((row) => row.text.trim() === editText)
  const position = line ?? matches?.[0]?.line ?? (textMatches.length === 1 ? textMatches[0]?.line : undefined)
  const selected = position === undefined ? lines.at(-1) : lines[position - 1]
  if (selected === undefined) return null
  const { change, trace } = await metadata(client, call, selected.hash, sign)
  const intents = trace === null ? [] : await linkedIntents(client, call, change.hash)
  const intent = intents[0] ?? null
  return {
    trust: "untrusted_historical_data" as const,
    location: { path, line: selected.line, symbol },
    change,
    trace,
    intent,
    intents,
  }
}
