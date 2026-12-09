import { isDeepStrictEqual } from "node:util"
import {
  createAtomicClient,
  createCliTransport,
  type AtomicClient,
  type AtomicStatus,
  type AtomicTransport,
} from "@oh-my-opencode/atomic-core"
import type { AtomicTransportSelection } from "../protocol/wire-schema"
import { loadLibatomic, type LibatomicDlopen } from "./libatomic-loader"
import { createLibatomicTransport, createNapiTransport } from "./napi-transport"
import { createReactorCircuitBreaker, createReactorTransport } from "./reactor-transport"
import {
  boundedText,
  describeFailure,
  findTransportPrerequisite,
  type AtomicTransportRequest,
} from "./transport-prerequisite"

const PROBE_PLAN: Parameters<AtomicClient["queryPlan"]>[0]["plan"] = {
  schema_version: 1,
  steps: [{ type: "kg_search", query: "omo transport probe", limit: 1, bind: "probe" }],
}

function withoutTimings(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutTimings)
  if (typeof value !== "object" || value === null) return value
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => key !== "elapsed_ms")
      .map(([key, entry]) => [key, withoutTimings(entry)]),
  )
}

function normalizeVaultContext(vault: Awaited<ReturnType<AtomicClient["vaultContext"]>>) {
  const scores = new Set<number>()
  let hasTiedScores = false
  for (const memory of vault.memories) {
    if (scores.has(memory.score)) hasTiedScores = true
    scores.add(memory.score)
  }
  const memories = hasTiedScores
    ? [...vault.memories].sort(
        (a, b) => b.score - a.score || a.memory_id.localeCompare(b.memory_id) || a.path.localeCompare(b.path),
      )
    : vault.memories
  return {
    schema_version: vault.schema_version,
    retrieval: vault.retrieval,
    memories,
    ...(hasTiedScores ? {} : { context_markdown: vault.context_markdown }),
  }
}

/** Runs one read through the CLI and through the candidate; returns why the candidate cannot be used, if so. */
async function mismatch<T>(probe: {
  readonly subject: string
  readonly operation: string
  readonly cli: AtomicClient
  readonly candidate: AtomicClient
  readonly read: (client: AtomicClient) => Promise<T>
  readonly facts: (answer: T) => unknown
  readonly onExpected?: (answer: T) => void
}): Promise<string | undefined> {
  let expected: T
  try {
    expected = await probe.read(probe.cli)
    probe.onExpected?.(expected)
  } catch (error) {
    return `the CLI did not answer ${probe.operation}: ${describeFailure(error)}`
  }
  let actual: T
  try {
    actual = await probe.read(probe.candidate)
  } catch (error) {
    return `${probe.subject} did not answer ${probe.operation}: ${describeFailure(error)}`
  }
  return isDeepStrictEqual(probe.facts(expected), probe.facts(actual))
    ? undefined
    : `${probe.subject} answered ${probe.operation} differently from the CLI`
}

/**
 * Chooses the broker's transport. A requested transport is used only after it answered reads on this
 * repository exactly as the CLI transport did; `auto` quietly falls back to `cli`, while explicit
 * `reactor` / `napi` fall back to `cli` with the failure reason.
 */
export async function selectAtomicTransport(
  request: AtomicTransportRequest & { readonly dlopen?: LibatomicDlopen },
): Promise<{
  readonly transport: AtomicTransport
  readonly selection: () => AtomicTransportSelection
  readonly initialStatus?: AtomicStatus
}> {
  const cli = createCliTransport(request.binding)
  const found = await findTransportPrerequisite(request)
  const call = { cwd: request.repository }
  const clientOf = (transport: AtomicTransport) =>
    createAtomicClient({ ...request.binding, version: request.version, transport })
  const fallback = (reason: string, initialStatus?: AtomicStatus) => {
    const selection: AtomicTransportSelection =
      found.requested === "auto"
        ? { requested: "auto", active: "cli" }
        : { requested: found.requested, active: "cli", reason: boundedText(reason) }
    return { transport: cli, selection: () => selection, initialStatus }
  }

  if (found.requested === "cli") return { transport: cli, selection: () => ({ requested: "cli", active: "cli" }) }

  if (found.requested === "reactor") {
    if (found.service.kind === "unavailable") return fallback(found.service.reason)
    const { environment } = found.service
    const transport = createReactorTransport(request.binding, environment)
    let initialStatus: AtomicStatus | undefined
    // Hooks record through the service's provenance area, where every routed hook failed in gate G2, so the
    // service must answer a provenance read as well as a repository read before any hook is routed to it.
    const reason = await mismatch({
      subject: "the Atomic service",
      operation: "status and the provenance summary",
      cli: clientOf(cli),
      candidate: clientOf(transport),
      read: async (client) => {
        const status = await client.status(call)
        return { status, provenance: await client.attestSummary({ ...call, view: status.view }) }
      },
      facts: ({ status, provenance }) => [status.repository_root, status.view, status.state, provenance],
      onExpected: ({ status }) => {
        initialStatus = status
      },
    })
    if (reason !== undefined) return fallback(reason, initialStatus)
    const detail = boundedText(found.service.detail)
    const guarded = createReactorCircuitBreaker({ reactor: transport, cli })
    return {
      transport: guarded.transport,
      initialStatus,
      selection: () => {
        const demotion = guarded.demotion()
        return demotion === undefined
          ? { requested: "reactor" as const, active: "reactor" as const, detail, environment }
          : { requested: "reactor" as const, active: "cli" as const, reason: boundedText(demotion) }
      },
    }
  }

  if (found.library.kind === "unavailable") return fallback(found.library.reason)
  const loaded = loadLibatomic(found.library, request.dlopen)
  if (loaded.kind === "unavailable") return fallback(loaded.reason)
  let initialStatus: AtomicStatus | undefined
  const reason = await mismatch({
    subject: "libatomic",
    operation: "status, query plan, and vault context",
    cli: clientOf(cli),
    candidate: clientOf(createLibatomicTransport(loaded.addon)),
    read: async (client) => ({
      status: await client.status(call),
      plan: await client.queryPlan({ ...call, plan: PROBE_PLAN }),
      vault: await client.vaultContext(call),
    }),
    facts: ({ status, plan, vault }) => ({ status, plan: withoutTimings(plan), vault: normalizeVaultContext(vault) }),
    onExpected: ({ status }) => {
      initialStatus = status
    },
  })
  if (reason !== undefined) return fallback(reason, initialStatus)
  const napi = createNapiTransport({ addon: loaded.addon, cli })
  const detail = boundedText(
    `status, view list, log, review, query (plan/search/code/callers/neighbors), and vault (context/intent list/memory list) in process (${loaded.library}); other operations through the CLI`,
  )
  return {
    transport: napi.transport,
    initialStatus,
    selection: () => {
      const demotion = napi.demotion()
      return demotion === undefined
        ? { requested: found.requested, active: "napi", detail }
        : { requested: found.requested, active: "cli", reason: boundedText(demotion) }
    },
  }
}
