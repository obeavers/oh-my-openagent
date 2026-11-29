import type { AtomicClient } from "./client"
import type { AtomicCallOptions } from "./client-runner"
import type { AtomicSessionLedger } from "./contracts"
import { AtomicError } from "./errors"

const NS = "https://atomic.dev/ns/workflow#"
const MAX_TURNS = 5
const MAX_LINKED_SESSIONS = 8
const MAX_CHANGE_LOOKUPS = 16

export type LedgerClient = Pick<AtomicClient, "sessionShow" | "intentGraph" | "change">
type Turn = AtomicSessionLedger[1][number]
type Graph = Awaited<ReturnType<LedgerClient["intentGraph"]>>

export async function optionalCompactionRead<T>(read: Promise<T>): Promise<T | undefined> {
  try {
    return await read
  } catch (error) {
    if (!(error instanceof AtomicError)) throw error
    return undefined
  }
}

function linkedTurns(graph: Graph, current: string) {
  const nodes = new Map(graph.nodes.map((node) => [node.id, node]))
  const root = nodes.get(graph.root)
  if (!root?.types.includes(`${NS}WorkIntent`)) return []
  const bound = new Set(
    graph.edges
      .filter(({ kind, to_id }) => kind === `${NS}hasPlan` && to_id === graph.root)
      .map(({ from_id }) => from_id),
  )
  const sessions = new Map<string, { newest: number; turns: Set<number> }>()
  for (const edge of graph.edges) {
    if (edge.kind !== `${NS}hasTurn` || !bound.has(edge.to_id)) continue
    const session = nodes.get(edge.from_id)
    const turn = nodes.get(edge.to_id)
    const number = turn?.metadata?.turn_number
    if (
      !session?.types.includes(`${NS}Session`) ||
      session.label === current ||
      !turn?.types.includes(`${NS}SessionTurn`) ||
      number === undefined
    )
      continue
    const entry = sessions.get(session.label) ?? { newest: 0, turns: new Set<number>() }
    const timestamp = Date.parse(turn.metadata?.created_at ?? "")
    if (Number.isFinite(timestamp)) entry.newest = Math.max(entry.newest, timestamp)
    entry.turns.add(number)
    sessions.set(session.label, entry)
  }
  return [...sessions].sort(([idA, a], [idB, b]) => b.newest - a.newest || idA.localeCompare(idB))
}

function ledgerTurns(ledger: AtomicSessionLedger | undefined, id: string) {
  return ledger?.[0].session_id === id ? ledger[1].filter((turn) => turn.session_id === id) : []
}

function newest(a: Turn, b: Turn) {
  return (b.timestamp ?? 0) - (a.timestamp ?? 0) || b.turn_number - a.turn_number
}

export async function readCompactionLedger(input: {
  readonly client: LedgerClient
  readonly call: AtomicCallOptions
  readonly sessionId: string
  readonly harness: string
  readonly intentId?: string
}) {
  const { client, call, sessionId, harness, intentId } = input
  const readLedger = (id: string) => optionalCompactionRead(client.sessionShow({ ...call, sessionId: id }))
  const [ownLedger, graph] = await Promise.all([
    readLedger(sessionId),
    intentId === undefined ? undefined : optionalCompactionRead(client.intentGraph({ ...call, id: intentId })),
  ])
  const own = ledgerTurns(ownLedger, sessionId)
    .sort((a, b) => b.turn_number - a.turn_number)
    .slice(0, MAX_TURNS)
  const linked = graph === undefined ? [] : linkedTurns(graph, sessionId).slice(0, MAX_LINKED_SESSIONS)
  const other = (
    await Promise.all(
      linked.map(async ([id, { turns }]) =>
        ledgerTurns(await readLedger(id), id).filter(
          (turn) => turns.has(turn.turn_number) && turn.timestamp !== undefined,
        ),
      ),
    )
  )
    .flat()
    .sort(newest)
    .slice(0, MAX_TURNS)
  const hashes = [...new Set([...own, ...other].flatMap((turn) => turn.change_hashes))]
  const changes = new Map(
    await Promise.all(
      hashes
        .slice(0, MAX_CHANGE_LOOKUPS)
        .map(async (hash) => [hash, await optionalCompactionRead(client.change({ ...call, hash }))] as const),
    ),
  )

  function row(turn: Turn, source: string) {
    return {
      harness: source,
      session: turn.session_id,
      turn: turn.turn_number,
      changes: turn.change_hashes.map((hash) => {
        const change = changes.get(hash)
        return { hash, files: change?.hash === hash ? [...new Set(change.hunks.map(({ path }) => path))] : undefined }
      }),
    }
  }

  return {
    own: own.map((turn) => row(turn, harness)),
    other: other.flatMap((turn) => {
      const source = turn.change_hashes
        .flatMap((hash) => {
          const change = changes.get(hash)
          return change?.hash === hash ? (change.ledger ?? []) : []
        })
        .find((entry) => entry.session_id === turn.session_id && entry.agent_name)
      return source === undefined ? [] : [row(turn, source.agent_name === "pi" ? "senpi" : source.agent_name)]
    }),
  }
}
